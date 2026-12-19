// Main-scene premultiplied cloud layer composite entry point (output target: rgba16float hdrSceneView).
// Concatenated after sceneDepthReconstruction.wgsl and unifiedCloudComposite.wgsl to reuse all orbital,
// curved-shell, and outer-rim denoising helpers with zero duplication.
// Binding budget:
//   - ucSceneSkyShellFragmentMain: group(1) compositeMaterialLayout(13) + group(2) sceneCompositeLayout(3) = 16.
//   - ucSceneCompositePrepassMain: group(1) compositePrepassMaterialLayout(8) + group(2) scenePrepassLayout(5) = 13.

@group(2) @binding(3) var ucSceneDepthTex: texture_depth_2d;
@group(2) @binding(6) var ucSceneBgColorTex: texture_2d<f32>;

// Meta-free perceptual cross-bilateral outer-rim filter (reads only ucCloudLayerTex to stay within 16 sampled textures).
fn ucLoadSceneDenoisedCloud(px: vec2i) -> vec4f {
  let c0 = textureLoad(ucCloudLayerTex, px, 0);
  if (uc.localEast.w > 0.5 || uc.phase.z <= 1.5 || uc.groundAlbedo.w < 0.5 || uc.shells[0].reserved.z > 2.5) {
    return c0;
  }
  let maxPx = vec2i(textureDimensions(ucCloudLayerTex)) - vec2i(1);
  let cL = textureLoad(ucCloudLayerTex, clamp(px + vec2i(-1, 0), vec2i(0), maxPx), 0);
  let cR = textureLoad(ucCloudLayerTex, clamp(px + vec2i(1, 0), vec2i(0), maxPx), 0);
  let cU = textureLoad(ucCloudLayerTex, clamp(px + vec2i(0, -1), vec2i(0), maxPx), 0);
  let cD = textureLoad(ucCloudLayerTex, clamp(px + vec2i(0, 1), vec2i(0), maxPx), 0);
  let maxA = max(c0.a, max(max(cL.a, cR.a), max(cU.a, cD.a)));
  if (maxA <= 0.002) {
    return c0;
  }
  let minA = min(c0.a, min(min(cL.a, cR.a), min(cU.a, cD.a)));
  let moved = uc.cameraDeltaLow.w > 0.5;
  let isLowDenoise = uc.phase.z > 2.5 && uc.marchA.x < 56.0;
  let needMicroContrast = !moved && !isLowDenoise && uc.cameraUp.w < 22000.0;
  // Exact zero-ALU bypass inside opaque cloud interiors whenever micro-contrast is inactive (rimW == 0 -> outP == c0P).
  if (minA >= 0.996 && !needMicroContrast) {
    return c0;
  }
  let rimW = smoothstep(0.002, 0.14, maxA) * smoothstep(0.996, 0.70, minA);
  let expGain = max(1e-4, uc.mieExtinction.w * uc.ozoneExtinction.w);
  let c0P = mzToPerceptual(c0, expGain);
  var sumP = mzToPerceptual(cL, expGain);
  var minN4 = sumP;
  var maxN4 = sumP;
  var lCur = mzLuma(sumP.rgb);
  var lMinN = lCur;
  var lMaxN = lCur;
  var lSum = lCur;
  var nP = mzToPerceptual(cR, expGain);
  sumP += nP;
  minN4 = min(minN4, nP);
  maxN4 = max(maxN4, nP);
  lCur = mzLuma(nP.rgb);
  lMinN = min(lMinN, lCur);
  lMaxN = max(lMaxN, lCur);
  lSum += lCur;
  nP = mzToPerceptual(cU, expGain);
  sumP += nP;
  minN4 = min(minN4, nP);
  maxN4 = max(maxN4, nP);
  lCur = mzLuma(nP.rgb);
  lMinN = min(lMinN, lCur);
  lMaxN = max(lMaxN, lCur);
  lSum += lCur;
  nP = mzToPerceptual(cD, expGain);
  sumP += nP;
  minN4 = min(minN4, nP);
  maxN4 = max(maxN4, nP);
  lCur = mzLuma(nP.rgb);
  lMinN = min(lMinN, lCur);
  lMaxN = max(lMaxN, lCur);
  lSum += lCur;
  let crossMeanP = sumP * 0.25;
  // Suppress 2x2 Bayer checkerboard & 1-px shimmering speckles on translucent rims before bilateral blend.
  var baseP = c0P;
  if (rimW > 0.01) {
    let rimPad = vec4f(select(0.010, 0.002, moved));
    let clampedRimP = clamp(c0P, max(vec4f(0.0), minN4 - rimPad), maxN4 + rimPad);
    baseP = mix(c0P, clampedRimP, rimW * select(0.68, 0.96, moved));
  }
  let delta = length(crossMeanP.rgb - baseP.rgb) + abs(crossMeanP.a - baseP.a) * 1.15;
  let edgeSim = exp(-delta * delta * 5.5);
  let thinRimMove = select(0.0, rimW * (1.0 - smoothstep(0.48, 0.88, c0P.a)), moved);
  let blend = clamp(max(rimW * edgeSim * select(0.45, 0.72, moved), thinRimMove * 0.68), 0.0, 0.84);
  var outP = mix(baseP, crossMeanP, blend);
  if (needMicroContrast) {
    let sharpStrength = (1.0 - blend * 0.90) * select(1.0, 0.65, uc.phase.z > 2.5);
    outP = ucApplyCloudMicroContrast(outP, lSum * 0.25, lMinN, lMaxN, minA, maxA, sharpStrength);
  }
  return mzFromPerceptual(outP, 1.0 / expGain);
}

// Offscreen reduced-resolution mid/high curved-shell prepass for the main scene (2x rgba16float MRT: back + front).
@fragment fn ucSceneSkyShellFragmentMain(@location(0) uv: vec2f) -> UcSkyShellOut {
  let empty = UcSkyShellOut(vec4f(0.0, 0.0, 0.0, 1.0), vec4f(0.0, 0.0, 0.0, 1.0));
  if (uc.groundAlbedo.w < 0.5) {
    return empty;
  }
  let highActive = UC_ENABLE_HIGH && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && ucHighOrbitalFade() > 0.002;
  if (!highActive) {
    return empty;
  }
  let fullDims = vec2i(uc.viewport.xy);
  let cldDims = vec2i(textureDimensions(ucCloudLayerTex));
  let maxPx = fullDims - vec2i(1);
  let maxCldPx = cldDims - vec2i(1);
  let fullPos = uv * uc.viewport.xy;
  let isLowTier = uc.phase.z > 2.5 && uc.marchA.x < 56.0;
  let isMedTier = !isLowTier && uc.marchA.x < 76.0;
  let stride = select(3i, select(4i, 5i, isLowTier), isLowTier || isMedTier);
  let basePx = vec2i(floor(fullPos)) / stride * stride;
  let cldScale = vec2f(cldDims) / max(vec2f(1.0), uc.viewport.xy);
  let pxCenter = clamp(vec2i(fullPos * cldScale), vec2i(0), maxCldPx);

  let lowFlagOn = uc.highFlags.x > 0.5;
  let lowOrbFade = ucLowOrbitalFade();
  let lowEnabled = lowFlagOn && lowOrbFade > 0.002;

  // Conservative 4-corner opacity check across the full-res footprint so cloud edges never drop high-cloud coverage.
  var minLowA = 0.0;
  var centerLowA = 0.0;
  if (lowEnabled) {
    let p00 = clamp(vec2i(vec2f(basePx) * cldScale), vec2i(0), maxCldPx);
    let p10 = clamp(vec2i(vec2f(basePx + vec2i(stride - 1, 0)) * cldScale), vec2i(0), maxCldPx);
    let p01 = clamp(vec2i(vec2f(basePx + vec2i(0, stride - 1)) * cldScale), vec2i(0), maxCldPx);
    let p11 = clamp(vec2i(vec2f(basePx + vec2i(stride - 1, stride - 1)) * cldScale), vec2i(0), maxCldPx);
    let a00 = clamp(textureLoad(ucCloudLayerTex, p00, 0).a, 0.0, 1.0) * lowOrbFade;
    let a10 = clamp(textureLoad(ucCloudLayerTex, p10, 0).a, 0.0, 1.0) * lowOrbFade;
    let a01 = clamp(textureLoad(ucCloudLayerTex, p01, 0).a, 0.0, 1.0) * lowOrbFade;
    let a11 = clamp(textureLoad(ucCloudLayerTex, p11, 0).a, 0.0, 1.0) * lowOrbFade;
    minLowA = min(min(a00, a10), min(a01, a11));
    centerLowA = clamp(textureLoad(ucCloudLayerTex, pxCenter, 0).a, 0.0, 1.0) * lowOrbFade;
  }
  let minLowTrans = (1.0 - minLowA) * smoothstep(0.9992, 0.993, minLowA);
  let lowFullyOpaque = lowEnabled && minLowTrans <= 0.0002;
  let minShellBotH = min(
    select(1.0e9, uc.shells[0].geom.x - ucShellBandHalfThickM(uc.shells[0]), uc.shells[0].geom.w > 0.5 && uc.shells[0].geom.y > 0.002),
    select(1.0e9, uc.shells[1].geom.x - ucShellBandHalfThickM(uc.shells[1]), uc.shells[1].geom.w > 0.5 && uc.shells[1].geom.y > 0.002)
  );
  if (lowFullyOpaque && uc.cameraUp.w < minShellBotH) {
    return empty;
  }

  let ray = ucPixelRay(fullPos);
  let dir = ray.dirMapped;
  // Take minimum Reverse-Z depth (farthest opaque surface) across the block so mountain silhouettes do not clip clouds early.
  let d00 = textureLoad(ucSceneDepthTex, clamp(basePx, vec2i(0), maxPx), 0);
  let d10 = textureLoad(ucSceneDepthTex, clamp(basePx + vec2i(stride - 1, 0), vec2i(0), maxPx), 0);
  let d01 = textureLoad(ucSceneDepthTex, clamp(basePx + vec2i(0, stride - 1), vec2i(0), maxPx), 0);
  let d11 = textureLoad(ucSceneDepthTex, clamp(basePx + vec2i(stride - 1, stride - 1), vec2i(0), maxPx), 0);
  let rawDepth = min(min(d00, d10), min(d01, d11));
  let surface = MZ_reconstructSceneDepth(
    fullPos,
    rawDepth,
    vec4f(0.0, 0.0, uc.viewport.xy),
    uc.invProjection,
    rawDepth > 0.0
  );
  let hitsGround = surface.valid;
  let opaqueDistM = select(2000000.0, max(0.0, dot(surface.positionEC, ray.dirEc)) * ray.mapFactor, hitsGround);

  var cldFront = -1.0;
  if (lowEnabled && centerLowA > 0.002) {
    cldFront = textureLoad(ucCloudFrontTex, pxCenter, 0).r;
  }
  let lowOpaque = lowEnabled && minLowTrans <= 0.002;
  let skyL = ucSampleSkyView(dir).rgb;
  return ucEvalSkyShellPrepass(uv, dir, hitsGround, opaqueDistM, lowEnabled, lowOpaque, cldFront, isLowTier, skyL);
}

struct UcSceneLowSample {
  rgb: vec3f,
  alpha: f32,
  frontM: f32,
}

fn ucSampleSceneLowCloud(posXY: vec2f, px: vec2i, opaqueDistM: f32, hitsGround: bool, needFront: bool) -> UcSceneLowSample {
  var cldL = vec3f(0.0);
  var cldA = 0.0;
  var cldFront = -1.0;
  let halfHist = i32(textureDimensions(ucCloudLayerTex).x) < i32(uc.viewport.x);
  if (halfHist) {
    // Per-tap Reverse-Z depth occlusion & contact feathering is already applied inside ucSampleHalfResCloudBilateral
    // so full-res building/mountain silhouettes never incur double-attenuation or 2x2 half-res staircase teeth.
    let bi = ucSampleHalfResCloudBilateral(posXY, opaqueDistM, hitsGround);
    cldL = bi.color.rgb * uc.mieExtinction.w;
    cldA = clamp(bi.color.a, 0.0, 1.0);
    if (cldA > 0.002) {
      cldFront = bi.frontM;
    }
  } else {
    let cld = ucLoadSceneDenoisedCloud(px);
    cldL = cld.rgb * uc.mieExtinction.w;
    cldA = clamp(cld.a, 0.0, 1.0);
    if (cldA > 0.002 && (hitsGround || needFront)) {
      let maxFrontPx = vec2i(textureDimensions(ucCloudFrontTex)) - vec2i(1);
      let zC = textureLoad(ucCloudFrontTex, clamp(px, vec2i(0), maxFrontPx), 0).r;
      cldFront = zC;
      if (hitsGround) {
        let featherM = clamp(opaqueDistM * 0.065, 55.0, 220.0);
        let backPadM = featherM * 0.35;
        let zL = textureLoad(ucCloudFrontTex, clamp(px + vec2i(-1, 0), vec2i(0), maxFrontPx), 0).r;
        let zR = textureLoad(ucCloudFrontTex, clamp(px + vec2i(1, 0), vec2i(0), maxFrontPx), 0).r;
        let zU = textureLoad(ucCloudFrontTex, clamp(px + vec2i(0, -1), vec2i(0), maxFrontPx), 0).r;
        let zD = textureLoad(ucCloudFrontTex, clamp(px + vec2i(0, 1), vec2i(0), maxFrontPx), 0).r;
        let vC = select(0.0, smoothstep(zC - backPadM, zC + featherM, opaqueDistM), zC >= 0.0);
        let vL = select(0.0, smoothstep(zL - backPadM, zL + featherM, opaqueDistM), zL >= 0.0);
        let vR = select(0.0, smoothstep(zR - backPadM, zR + featherM, opaqueDistM), zR >= 0.0);
        let vU = select(0.0, smoothstep(zU - backPadM, zU + featherM, opaqueDistM), zU >= 0.0);
        let vD = select(0.0, smoothstep(zD - backPadM, zD + featherM, opaqueDistM), zD >= 0.0);
        let depthVis = vC * 0.40 + (vL + vR + vU + vD) * 0.15;
        cldL *= depthVis;
        cldA *= depthVis;
      }
    }
  }
  return UcSceneLowSample(cldL, cldA, cldFront);
}

// Shared core for full-res scene prepass cloud layer evaluation (supports compile-time orbital pruning via UC_ENABLE_ORBITAL_COMPOSITE).
fn ucEvalScenePrepassLayer(pos: vec4f) -> vec4f {
  if (uc.groundAlbedo.w < 0.5) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let px = vec2i(pos.xy);
  let uv = pos.xy / uc.viewport.xy;
  let ray = ucPixelRay(pos.xy);
  let dir = ray.dirMapped;

  let rawDepth = textureLoad(ucSceneDepthTex, px, 0);
  let surface = MZ_reconstructSceneDepth(
    pos.xy,
    rawDepth,
    vec4f(0.0, 0.0, uc.viewport.xy),
    uc.invProjection,
    rawDepth > 0.0
  );
  let hitsGround = surface.valid;
  let opaqueDistM = select(1.0e9, max(0.0, dot(surface.positionEC, ray.dirEc)) * ray.mapFactor, hitsGround);

  let lowFlagOn = uc.highFlags.x > 0.5;
  let lowVolW = select(select(1.0, ucLowOrbitalFade(), UC_ENABLE_ORBITAL_COMPOSITE), 0.0, UC_ORBIT_ONLY_COMPOSITE);
  let highVolW = select(select(1.0, ucHighOrbitalFade(), UC_ENABLE_ORBITAL_COMPOSITE), 0.0, UC_ORBIT_ONLY_COMPOSITE);
  let lowEnabled = !UC_ORBIT_ONLY_COMPOSITE && lowFlagOn && lowVolW > 0.002;
  let highActive = !UC_ORBIT_ONLY_COMPOSITE && UC_ENABLE_HIGH && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && highVolW > 0.002;

  var cldL = vec3f(0.0);
  var cldA = 0.0;
  if (lowEnabled) {
    let sampledLow = ucSampleSceneLowCloud(pos.xy, px, opaqueDistM, hitsGround, false);
    cldL = sampledLow.rgb;
    cldA = sampledLow.alpha;
  }

  let lowTrans = (1.0 - cldA) * smoothstep(0.9992, 0.993, cldA);
  let lowFullyOpaque = lowEnabled && lowTrans <= 0.0002;
  let useSkyShell = highActive && !(lowFullyOpaque && lowVolW >= 0.998 && uc.cameraUp.w < uc.shell.y);

  var shBack = vec4f(0.0, 0.0, 0.0, 1.0);
  var shFront = vec4f(0.0, 0.0, 0.0, 1.0);
  var backT = 1.0;
  var frontT = 1.0;
  if (useSkyShell) {
    shBack = textureSampleLevel(ucSkyShellBackTex, ucClampLinear, uv, 0.0);
    backT = clamp(shBack.a, 0.0, 1.0);
    // Below low-cloud top (camH < shell.y), splitDist == -1 so shFront is identically (0, 0, 0, 1).
    if (uc.cameraUp.w >= uc.shell.y) {
      shFront = textureSampleLevel(ucSkyShellFrontTex, ucClampLinear, uv, 0.0);
      frontT = clamp(shFront.a, 0.0, 1.0);
    }
  }

  let needLowOrb = UC_ENABLE_ORBITAL_COMPOSITE && (lowVolW < 0.998 || (!lowFullyOpaque && uc.cameraUp.w >= 14000.0));
  let needHighOrb = UC_ENABLE_ORBITAL_COMPOSITE && (highVolW < 0.998 || (!lowFullyOpaque && uc.cameraUp.w >= 16000.0));
  var orb = ucEmptyGlobalPlanetLayers();
  if (UC_ENABLE_ORBITAL_COMPOSITE && (needLowOrb || needHighOrb)) {
    let skyL = ucSampleSkyView(dir).rgb;
    orb = ucEvalGlobalPlanetCloud(
      dir,
      hitsGround,
      opaqueDistM,
      skyL,
      lowFlagOn,
      uc.highFlags.y > 0.5,
      needLowOrb,
      needHighOrb
    );
  }

  // Same-medium complementary premultiplied interpolation for the lower cloud deck (F(X, X, w) == X).
  let volLowRgb = select(vec3f(0.0), cldL, lowEnabled);
  let volLowT = select(1.0, lowTrans, lowEnabled);
  let lowBlendW = clamp(lowVolW * (1.0 - orb.lowFarW), 0.0, 1.0);
  let lowLayer = select(
    vec4f(volLowRgb, volLowT),
    ucMixPremulLayer(orb.lowRgb, orb.lowA, volLowRgb, volLowT, lowBlendW),
    UC_ENABLE_ORBITAL_COMPOSITE && needLowOrb && (lowBlendW < 0.998)
  );

  var cloudRgb = vec3f(0.0);
  var cloudTrans = 1.0;
  if (useSkyShell) {
    let highBlendW = clamp(highVolW * (1.0 - orb.highFarW), 0.0, 1.0);
    let hiFrontLayer = select(
      vec4f(shFront.rgb, frontT),
      ucMixPremulLayer(orb.highRgb, orb.highA, shFront.rgb, frontT, highBlendW),
      UC_ENABLE_ORBITAL_COMPOSITE && needHighOrb && (highBlendW < 0.998)
    );
    cloudRgb = shBack.rgb;
    cloudTrans = backT;
    cloudRgb = lowLayer.rgb + cloudRgb * lowLayer.a;
    cloudTrans *= lowLayer.a;
    cloudRgb = hiFrontLayer.rgb + cloudRgb * hiFrontLayer.a;
    cloudTrans *= hiFrontLayer.a;
  } else {
    cloudRgb = lowLayer.rgb;
    cloudTrans = lowLayer.a;
    if (UC_ENABLE_ORBITAL_COMPOSITE && orb.highA > 0.001) {
      let orbHiT = clamp(1.0 - orb.highA, 0.0, 1.0);
      cloudRgb = orb.highRgb + cloudRgb * orbHiT;
      cloudTrans *= orbHiT;
    }
  }

  let scaledRgb = clamp(max(vec3f(0.0), cloudRgb) * uc.ozoneExtinction.w, vec3f(0.0), vec3f(60000.0));
  return vec4f(scaledRgb, clamp(cloudTrans, 0.0, 1.0));
}

// Fast full-resolution scene composite consuming the offscreen back/front sky-shell MRT (static call graph omits ucShellEval).
@fragment fn ucSceneCompositePrepassMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return ucEvalScenePrepassLayer(pos);
}

// Fused full-res prepass composite + premultiplied over onto rgba32float commonHdr (10+6=16 sampled textures, eliminates full-screen hdrScene write+read + SceneOver pass).
@fragment fn ucSceneCompositeOverPrepassMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = vec2i(pos.xy);
  let bg = textureLoad(ucSceneBgColorTex, px, 0);
  if (uc.groundAlbedo.w < 0.5) {
    return vec4f(max(vec3f(0.0), bg.rgb), clamp(bg.a, 0.0, 1.0));
  }
  let auditMode = uc.shells[0].reserved.z;
  if (auditMode > 2.5) {
    let cldDims = vec2i(textureDimensions(ucCloudLayerTex));
    let cldPx = clamp(
      vec2i(pos.xy * (vec2f(cldDims) / max(vec2f(1.0), uc.viewport.xy))),
      vec2i(0),
      cldDims - vec2i(1)
    );
    let c = textureLoad(ucCloudLayerTex, cldPx, 0);
    let hmRgb = select(
      vec3f(0.03, 0.05, 0.14),
      clamp(c.rgb * (uc.mieExtinction.w * uc.ozoneExtinction.w), vec3f(0.0), vec3f(1.0)),
      c.a > 0.002
    );
    return vec4f(hmRgb, 1.0);
  }
  if (auditMode > 1.5) {
    let rawD = textureLoad(ucSceneDepthTex, px, 0);
    let rayR = ucPixelRay(pos.xy);
    let surfR = MZ_reconstructSceneDepth(
      pos.xy,
      rawD,
      vec4f(0.0, 0.0, uc.viewport.xy),
      uc.invProjection,
      rawD > 0.0
    );
    let opqM = select(1.0e9, max(0.0, dot(surfR.positionEC, rayR.dirEc)) * rayR.mapFactor, surfR.valid);
    let cldDimsR = vec2i(textureDimensions(ucCloudLayerTex));
    let cldPxR = clamp(
      vec2i(pos.xy * (vec2f(cldDimsR) / max(vec2f(1.0), uc.viewport.xy))),
      vec2i(0),
      cldDimsR - vec2i(1)
    );
    let cfC = textureLoad(ucCloudFrontTex, cldPxR, 0).r;
    let cfR = textureLoad(ucCloudFrontTex, min(cldPxR + vec2i(1, 0), cldDimsR - vec2i(1)), 0).r;
    let cfD = textureLoad(ucCloudFrontTex, min(cldPxR + vec2i(0, 1), cldDimsR - vec2i(1)), 0).r;
    let cVal = textureLoad(ucCloudLayerTex, cldPxR, 0);
    if (cVal.a < 0.002 && cfC < 0.0 && !surfR.valid) {
      return vec4f(vec3f(0.04, 0.05, 0.09), 1.0);
    }
    var disc = 0.0;
    if (cfC >= 0.0 && cfR >= 0.0) {
      disc = max(disc, abs(cfC - cfR) / max(450.0, cfC * 0.25));
    } else if ((cfC >= 0.0) != (cfR >= 0.0)) {
      disc = max(disc, 0.65);
    }
    if (cfC >= 0.0 && cfD >= 0.0) {
      disc = max(disc, abs(cfC - cfD) / max(450.0, cfC * 0.25));
    } else if ((cfC >= 0.0) != (cfD >= 0.0)) {
      disc = max(disc, 0.65);
    }
    var geomEdge = 0.0;
    if (surfR.valid && cfC >= 0.0) {
      let nearInt = 1.0 - smoothstep(40.0, 520.0, abs(opqM - cfC));
      let behindRej = select(0.0, 0.85, cfC >= opqM - 60.0);
      geomEdge = max(nearInt * 0.95, behindRej);
    }
    let movedBoost = select(0.0, 0.26, uc.cameraDeltaLow.w > 0.5);
    let rimBand = smoothstep(0.02, 0.95, cVal.a) * (1.0 - smoothstep(0.92, 0.995, cVal.a));
    let rejMetric = select(
      clamp(max(disc * 0.72, geomEdge) + movedBoost * rimBand, 0.0, 1.0),
      1.0,
      uc.temporal.x < 0.5 && cVal.a > 0.002
    );
    return vec4f(ucAuditHeatRamp(rejMetric), 1.0);
  }
  let layer = ucEvalScenePrepassLayer(pos);
  if (auditMode > 0.5) {
    return vec4f(max(vec3f(0.0), layer.rgb), 1.0);
  }
  let trans = clamp(layer.a, 0.0, 1.0);
  let rgb = max(vec3f(0.0), layer.rgb + bg.rgb * trans);
  let alpha = clamp((1.0 - trans) + bg.a * trans, 0.0, 1.0);
  return vec4f(rgb, alpha);
}

@fragment fn ucSceneCompositeFragmentMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  if (uc.groundAlbedo.w < 0.5) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let px = vec2i(pos.xy);
  let uv = pos.xy / uc.viewport.xy;
  let ray = ucPixelRay(pos.xy);
  let dir = ray.dirMapped;

  // Reconstruct Reverse-Z opaque scene distance along the mapped ray (background clears to 0.0).
  let rawDepth = textureLoad(ucSceneDepthTex, px, 0);
  let surface = MZ_reconstructSceneDepth(
    pos.xy,
    rawDepth,
    vec4f(0.0, 0.0, uc.viewport.xy),
    uc.invProjection,
    rawDepth > 0.0
  );
  let hitsGround = surface.valid;
  let opaqueDistM = select(1.0e9, max(0.0, dot(surface.positionEC, ray.dirEc)) * ray.mapFactor, hitsGround);

  let lowFlagOn = uc.highFlags.x > 0.5;
  let lowVolW = ucLowOrbitalFade();
  let highVolW = ucHighOrbitalFade();
  let lowEnabled = lowFlagOn && lowVolW > 0.002;
  let highActive = UC_ENABLE_HIGH && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && highVolW > 0.002;

  var cldL = vec3f(0.0);
  var cldA = 0.0;
  var cldFront = -1.0;
  if (lowEnabled) {
    let sampledLow = ucSampleSceneLowCloud(pos.xy, px, opaqueDistM, hitsGround, true);
    cldL = sampledLow.rgb;
    cldA = sampledLow.alpha;
    cldFront = sampledLow.frontM;
  }

  let lowTrans = (1.0 - cldA) * smoothstep(0.9992, 0.993, cldA);
  let lowFullyOpaque = lowEnabled && lowTrans <= 0.0002;
  let needHigh = highActive && !(lowFullyOpaque && lowVolW >= 0.998 && uc.cameraUp.w < uc.shell.y);
  let needLowOrb = lowVolW < 0.998 || (!lowFullyOpaque && uc.cameraUp.w >= 14000.0);
  let needHighOrb = highVolW < 0.998 || (!lowFullyOpaque && uc.cameraUp.w >= 16000.0);

  var skyL = vec3f(0.0);
  if (needLowOrb || needHighOrb || needHigh) {
    skyL = ucSampleSkyView(dir).rgb;
  }
  var orb = ucEmptyGlobalPlanetLayers();
  if (needLowOrb || needHighOrb) {
    orb = ucEvalGlobalPlanetCloud(
      dir,
      hitsGround,
      opaqueDistM,
      skyL,
      lowFlagOn,
      uc.highFlags.y > 0.5,
      needLowOrb,
      needHighOrb
    );
  }

  let volLowRgb = select(vec3f(0.0), cldL, lowEnabled);
  let volLowT = select(1.0, lowTrans, lowEnabled);
  let lowBlendW = clamp(lowVolW * (1.0 - orb.lowFarW), 0.0, 1.0);
  let lowLayer = select(
    vec4f(volLowRgb, volLowT),
    ucMixPremulLayer(orb.lowRgb, orb.lowA, volLowRgb, volLowT, lowBlendW),
    needLowOrb && (lowBlendW < 0.998)
  );
  let lowHasSignal = (1.0 - lowLayer.a) > 0.0005 || any(lowLayer.rgb > vec3f(1e-5));

  var cloudRgb = vec3f(0.0);
  var cloudTrans = 1.0;
  if (needHigh) {
    let isLowTier = uc.phase.z > 2.5 && uc.marchA.x < 56.0;
    let lowOpaque = lowEnabled && lowVolW >= 0.998 && lowTrans <= 0.002;
    let shellGroundT = select(2000000.0, opaqueDistM, hitsGround);

    let emptyHit = UcShellHit(vec3f(0.0), 0.0, -1.0);
    var hits = array<UcShellHit, 4>(emptyHit, emptyHit, emptyHit, emptyHit);
    let shellCount = min(UC_SHELL_COUNT, u32(uc.highFlags.z + 0.5));
    for (var sh = 0u; sh < shellCount; sh++) {
      let pair = ucShellEval(uc.shells[sh], uv, dir, hitsGround, shellGroundT, lowOpaque, isLowTier, skyL);
      hits[sh * 2u] = pair.h0;
      hits[sh * 2u + 1u] = pair.h1;
    }

    for (var i = 0u; i < 3u; i++) {
      for (var j = i + 1u; j < 4u; j++) {
        if (hits[j].dist > hits[i].dist) {
          let tmp = hits[i];
          hits[i] = hits[j];
          hits[j] = tmp;
        }
      }
    }

    let hasLowDepth = lowEnabled && cldA > 0.002 && cldFront >= 0.0;
    var lowDone = !lowHasSignal;
    let highBlendW = clamp(highVolW * (1.0 - orb.highFarW), 0.0, 1.0);
    if (highBlendW < 0.998 && uc.cameraUp.w > 24000.0) {
      var hiRgb = vec3f(0.0);
      var hiT = 1.0;
      for (var k = 0u; k < 4u; k++) {
        let h = hits[k];
        if (h.dist < 0.0 || h.alpha <= 0.000005) {
          continue;
        }
        hiRgb = ucShellBlendOver(hiRgb, h);
        hiT *= clamp(1.0 - h.alpha, 0.0, 1.0);
      }
      let hiMixed = ucMixPremulLayer(orb.highRgb, orb.highA, hiRgb, hiT, highBlendW);
      cloudRgb = lowLayer.rgb;
      cloudTrans = lowLayer.a;
      cloudRgb = hiMixed.rgb + cloudRgb * hiMixed.a;
      cloudTrans *= hiMixed.a;
    } else {
      for (var k = 0u; k < 4u; k++) {
        let h = hits[k];
        if (h.dist < 0.0 || h.alpha <= 0.000005) {
          continue;
        }
        if (!lowDone && hasLowDepth && h.dist < cldFront) {
          cloudRgb = lowLayer.rgb + cloudRgb * lowLayer.a;
          cloudTrans *= lowLayer.a;
          lowDone = true;
        }
        cloudRgb = ucShellBlendOver(cloudRgb, h);
        cloudTrans *= clamp(1.0 - h.alpha, 0.0, 1.0);
      }
      if (!lowDone) {
        cloudRgb = lowLayer.rgb + cloudRgb * lowLayer.a;
        cloudTrans *= lowLayer.a;
      }
    }
  } else {
    cloudRgb = lowLayer.rgb;
    cloudTrans = lowLayer.a;
    if (orb.highA > 0.001) {
      let orbHiT = clamp(1.0 - orb.highA, 0.0, 1.0);
      cloudRgb = orb.highRgb + cloudRgb * orbHiT;
      cloudTrans *= orbHiT;
    }
  }

  let scaledRgb = clamp(max(vec3f(0.0), cloudRgb) * uc.ozoneExtinction.w, vec3f(0.0), vec3f(60000.0));
  return vec4f(scaledRgb, clamp(cloudTrans, 0.0, 1.0));
}
