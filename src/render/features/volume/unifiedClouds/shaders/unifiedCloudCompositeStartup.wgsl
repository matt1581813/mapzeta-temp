// Ultra-light Stage-1 startup HDR composite shader (~195 lines, ~950 lines total module vs 6,783-line full composite):
//   - Renders matching atmosphere skyView, solar disk + Mie aureole, Esri 4K WGS84 basemap + aerial perspective,
//     and 4-tap depth-gated lower volumetric clouds in ~500 ms cold compile time.
//   - Hot-swaps seamlessly to full ucCompositePrepassPipeline (ground cloud shadows, orbital clouds, mid/high curved
//     sky-shells) once Stage-2A parallel background compilation completes.

@group(2) @binding(0) var ucCloudLayerTex: texture_2d<f32>;
@group(2) @binding(1) var ucCloudFrontTex: texture_2d<f32>;
@group(2) @binding(7) var ucEarthBaseMapTex: texture_2d<f32>;

fn ucStartupGeodeticLat(unitN: vec3f) -> f32 {
  let zRatio = uc.mapScale.z / max(1e-6, uc.mapScale.x);
  let nGeo = normalize(vec3f(unitN.xy, unitN.z * zRatio));
  return asin(clamp(nGeo.z, -1.0, 1.0));
}

fn ucStartupLowOrbitalFade() -> f32 {
  if (uc.globalCloud.x < 0.5 || uc.globalCloud.y <= 0.01) {
    return 1.0;
  }
  return 1.0 - smoothstep(28000.0, 64000.0, max(0.0, uc.cameraUp.w));
}

fn ucStartupSampleHalfResCloud(fullPos: vec2f, opaqueDistM: f32, hasOpaque: bool) -> vec4f {
  let cldDims = vec2i(textureDimensions(ucCloudLayerTex));
  let maxPx = cldDims - vec2i(1);
  let uv = fullPos / max(vec2f(1.0), uc.viewport.xy);
  let xy = uv * vec2f(cldDims) - vec2f(0.5);
  let base = vec2i(floor(xy));
  let f = fract(xy);
  let p00 = clamp(base, vec2i(0), maxPx);
  let p10 = clamp(base + vec2i(1, 0), vec2i(0), maxPx);
  let p01 = clamp(base + vec2i(0, 1), vec2i(0), maxPx);
  let p11 = clamp(base + vec2i(1, 1), vec2i(0), maxPx);
  let z00 = textureLoad(ucCloudFrontTex, p00, 0).r;
  let z10 = textureLoad(ucCloudFrontTex, p10, 0).r;
  let z01 = textureLoad(ucCloudFrontTex, p01, 0).r;
  let z11 = textureLoad(ucCloudFrontTex, p11, 0).r;
  if (z00 < 0.0 && z10 < 0.0 && z01 < 0.0 && z11 < 0.0) {
    return vec4f(0.0);
  }
  let pts = array<vec2i, 4>(p00, p10, p01, p11);
  let zs = array<f32, 4>(z00, z10, z01, z11);
  let isHalfResEdge = (cldDims.x * 2 <= i32(uc.viewport.x) + 2) &&
    ((z00 < 0.0) || (z10 < 0.0) || (z01 < 0.0) || (z11 < 0.0));
  let sf = select(f, mix(f, smoothstep(vec2f(0.14), vec2f(0.86), f), 0.38), isHalfResEdge);
  let ws = array<f32, 4>(
    (1.0 - sf.x) * (1.0 - sf.y),
    sf.x * (1.0 - sf.y),
    (1.0 - sf.x) * sf.y,
    sf.x * sf.y
  );
  var sumC = vec4f(0.0);
  var totalW = 0.0;
  for (var i = 0; i < 4; i++) {
    let z = zs[i];
    if (hasOpaque && z >= 0.0 && z >= opaqueDistM - 60.0) {
      continue;
    }
    let w = ws[i];
    totalW += w;
    if (z >= 0.0) {
      sumC += textureLoad(ucCloudLayerTex, pts[i], 0) * w;
    }
  }
  if (totalW <= 1e-6) {
    return vec4f(0.0);
  }
  return sumC / totalW;
}

@fragment fn ucCompositeStartupMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = vec2i(pos.xy);
  let uv = pos.xy / max(vec2f(1.0), uc.viewport.xy);
  let ray = ucPixelRay(pos.xy);
  let dir = ray.dirMapped;

  let lowFlagOn = uc.groundAlbedo.w > 0.5 && uc.highFlags.x > 0.5;
  let lowVolW = ucStartupLowOrbitalFade();
  let lowEnabled = lowFlagOn && lowVolW > 0.002;
  let gnd = ucSphereRoots(dir, 0.0);
  let hitsGround = gnd.y > 0.0 && gnd.x >= 0.0;

  var cldL = vec3f(0.0);
  var cldA = 0.0;
  if (lowEnabled) {
    let halfHist = i32(textureDimensions(ucCloudLayerTex).x) < i32(uc.viewport.x);
    let cSample = select(
      textureLoad(ucCloudLayerTex, px, 0),
      ucStartupSampleHalfResCloud(pos.xy, gnd.x, hitsGround),
      halfHist
    );
    cldL = cSample.rgb * uc.mieExtinction.w;
    cldA = clamp(cSample.a, 0.0, 1.0);
  }
  let diskSafety = smoothstep(0.9985, 0.985, cldA * lowVolW);
  let skyTrans = (1.0 - cldA) * smoothstep(0.9992, 0.993, cldA);
  let lowFullyOpaque = lowEnabled && skyTrans <= 0.0002;

  let skyTex = ucSampleSkyView(dir);
  var sceneL = skyTex.rgb;

  let hasSun = uc.sunDirLux.w > 0.0;
  let sunDir = uc.sunDirLux.xyz;
  let cosS = select(-1.0, dot(dir, sunDir), hasSun);
  let nearSunCone = !hitsGround && hasSun && cosS > 0.60;

  if (!hitsGround) {
    if (nearSunCone) {
      let hCamKm = max(0.0, uc.cameraUp.w * 0.001);
      let camUp = uc.cameraUp.xyz;
      let sunMu = dot(camUp, sunDir);
      let dirMu = dot(camUp, dir);
      let sunElevDeg = asin(clamp(sunMu, -1.0, 1.0)) * 57.2957795;
      let sunLimbAng = acos(clamp(cosS, -1.0, 1.0));
      let sunCenterT = ucSampleTransmittance(hCamKm, sunMu);
      let diskT = ucSampleTransmittance(hCamKm, dirMu);
      let sunRad = 0.004653 * max(0.5, uc.sunOpticsA.x);
      let sunAngOut = max(0.0, sunLimbAng - sunRad * 0.85);
      let aaRad = max(0.00045, uc.mapScale.w * 0.85);
      let diskEdge = smoothstep(sunRad + aaRad, max(0.0, sunRad - aaRad), sunLimbAng);
      let rNorm = clamp(sunLimbAng / sunRad, 0.0, 1.0);
      let muLimb = sqrt(max(0.0, 1.0 - rNorm * rNorm));
      let limbDark = vec3f(1.0) - vec3f(0.45, 0.62, 0.82) * (1.0 - muLimb);
      let diskRad = diskT * limbDark * uc.sunColor.rgb * (uc.sunDirLux.w / 6.794e-5) * diskEdge * diskSafety;
      let sunLowFactor = (1.0 - smoothstep(1.0, 15.5, sunElevDeg)) * smoothstep(-1.0, 0.25, sunElevDeg);
      let atmoScale = exp(-hCamKm * (1.0 / 5.5));
      let coronaInt = max(0.0, uc.sunOpticsA.z);
      let coreScale = mix(0.0038, 0.024, sunLowFactor) * mix(0.32, 1.0, atmoScale) * max(0.2, uc.sunOpticsA.y);
      let corePsf = 1.0 / pow(1.0 + sunAngOut / max(1e-4, coreScale), 2.45);
      let coreAmp = mix(0.30, 3.60, sunLowFactor) * (0.10 + 0.90 * atmoScale) * coronaInt;
      let sunIrr = sunCenterT * uc.sunColor.rgb * uc.sunDirLux.w;
      sceneL += diskRad + sunIrr * (corePsf * coreAmp);
    }
  } else if (!(lowFullyOpaque && lowVolW >= 0.998)) {
    let gDist = gnd.x;
    let gPos = dir * gDist;
    let gUp = ucUnitUpAt(gPos);
    let earthDims = textureDimensions(ucEarthBaseMapTex, 0);
    let hasEarthMap = earthDims.x > 2u;
    var albedo = uc.groundAlbedo.rgb;
    var oceanMask = 0.0;

    if (hasEarthMap) {
      let latE = ucStartupGeodeticLat(gUp);
      let lonE = atan2(gUp.y, gUp.x);
      let uE = fract(lonE * (0.5 * UC_INV_PI) + 0.5);
      let vEBase = 0.5 - latE * UC_INV_PI;
      let gViewMuE = max(0.16, abs(dot(gUp, dir)));
      let gFootE = (gDist * uc.mapScale.w) / gViewMuE;
      let eMpt = (2.0 * UC_PI * uc.planet.x) / f32(earthDims.x);
      let eMaxLod = max(0.0, log2(f32(earthDims.x)) - 1.0);
      let eLod = clamp(log2(max(1.0, gFootE / max(1.0, eMpt))), 0.0, eMaxLod);
      let ePadV = min(0.45, (0.5 * exp2(eLod)) / max(1.0, f32(earthDims.y)));
      let earthSamp = textureSampleLevel(
        ucEarthBaseMapTex,
        ucRepeatLinear,
        vec2f(uE, clamp(vEBase, ePadV, 1.0 - ePadV)),
        eLod
      );
      oceanMask = clamp(earthSamp.a, 0.0, 1.0);
      let esriLin = pow(max(earthSamp.rgb, vec3f(0.0)), vec3f(2.2));
      let landBoost = esriLin * vec3f(1.12, 1.08, 1.02);
      let oceanBoost = max(esriLin * vec3f(0.72, 1.04, 1.38), vec3f(0.008, 0.026, 0.068));
      albedo = mix(landBoost, oceanBoost, oceanMask);
    }

    var gndIrr = vec3f(0.0);
    var sunSpecL = vec3f(0.0);
    if (hasSun) {
      let muS = dot(gUp, sunDir);
      let gSunT = ucSampleTransmittance(0.0, muS) * max(0.0, muS);
      gndIrr += (gSunT + ucSampleSkyIrradiance(0.0, muS)) * uc.sunColor.rgb * uc.sunDirLux.w;
      if (oceanMask > 0.01 && muS > 0.02) {
        let halfV = normalize(sunDir - dir);
        let ndh = max(0.0, dot(gUp, halfV));
        let ndv = max(0.0, dot(gUp, -dir));
        let fresnel = 0.16 + 0.84 * pow(1.0 - ndv, 4.2);
        let spec = (pow(ndh, 1600.0) * 0.82 + pow(ndh, 520.0) * 0.015) * fresnel * oceanMask;
        sunSpecL = gSunT * uc.sunColor.rgb * uc.sunDirLux.w * spec;
      }
    }
    if (uc.moonDirLux.w > 0.0) {
      let muM = dot(gUp, uc.moonDirLux.xyz);
      gndIrr += (ucSampleTransmittance(0.0, muM) * max(0.0, muM) +
                 ucSampleSkyIrradiance(0.0, muM)) * uc.moonColor.rgb * uc.moonDirLux.w;
    }
    let gndRad = albedo * gndIrr * UC_INV_PI + sunSpecL;
    let air = ucSampleAerialPerspective(uv, dir, gDist);
    let gndFinal = gndRad * air.transmittance + air.inScatter;
    let hCam = max(0.0, uc.cameraUp.w);
    let rCam = uc.planet.x + hCam;
    let horizMu = -sqrt(max(0.0, hCam * (2.0 * uc.planet.x + hCam))) / rCam;
    let horizPx = (horizMu - dot(dir, uc.cameraUp.xyz)) / max(1e-6, uc.mapScale.w);
    let gndCov = smoothstep(0.0, 1.55, horizPx);
    sceneL = mix(skyTex.rgb, gndFinal, gndCov);
  }

  let volLowRgb = select(vec3f(0.0), cldL, lowEnabled);
  let volLowT = select(1.0, skyTrans, lowEnabled);
  let hdr = max(vec3f(0.0), volLowRgb + sceneL * volLowT);
  let exposed = clamp(hdr * uc.ozoneExtinction.w, vec3f(0.0), vec3f(60000.0));
  return vec4f(exposed, 1.0);
}
