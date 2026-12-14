// Main-scene premultiplied cloud layer composite entry point (output target: rgba16float hdrSceneView).
// Concatenated after sceneDepthReconstruction.wgsl and unifiedCloudComposite.wgsl to reuse all orbital,
// curved-shell, and outer-rim denoising helpers with zero duplication.
// Binding budget:
//   - ucSceneSkyShellFragmentMain: group(1) compositeMaterialLayout(13) + group(2) sceneCompositeLayout(3) = 16.
//   - ucSceneCompositePrepassMain: group(1) compositePrepassMaterialLayout(8) + group(2) scenePrepassLayout(5) = 13.

@group(2) @binding(3) var ucSceneDepthTex: texture_depth_2d;

// Meta-free perceptual cross-bilateral outer-rim filter (reads only ucCloudLayerTex to stay within 16 sampled textures).
fn ucLoadSceneDenoisedCloud(px: vec2i) -> vec4f {
  let c0 = textureLoad(ucCloudLayerTex, px, 0);
  if (uc.localEast.w > 0.5 || uc.phase.z <= 1.5 || uc.groundAlbedo.w < 0.5) {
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
  let rimW = smoothstep(0.002, 0.14, maxA) * smoothstep(0.996, 0.70, minA);
  let expGain = max(1e-4, uc.mieExtinction.w * uc.ozoneExtinction.w);
  let c0P = mzToPerceptual(c0, expGain);
  let crossMeanP = (
    mzToPerceptual(cL, expGain) +
    mzToPerceptual(cR, expGain) +
    mzToPerceptual(cU, expGain) +
    mzToPerceptual(cD, expGain)
  ) * 0.25;
  let delta = length(crossMeanP.rgb - c0P.rgb) + abs(crossMeanP.a - c0P.a) * 1.15;
  let edgeSim = exp(-delta * delta * 5.5);
  let moved = uc.cameraDeltaLow.w > 0.5;
  let blend = clamp(rimW * edgeSim * select(0.45, 0.62, moved), 0.0, 0.68);
  let outP = mix(c0P, crossMeanP, blend);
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
  let fullDims = vec2i(textureDimensions(ucCloudLayerTex));
  let maxPx = fullDims - vec2i(1);
  let fullPos = uv * uc.viewport.xy;
  let isLowTier = uc.phase.z > 2.5 && uc.marchA.x < 70.0;
  let stride = select(2i, 4i, isLowTier);
  let basePx = vec2i(floor(fullPos)) / stride * stride;
  let pxCenter = clamp(vec2i(fullPos), vec2i(0), maxPx);

  let lowFlagOn = uc.highFlags.x > 0.5;
  let lowOrbFade = ucLowOrbitalFade();
  let lowEnabled = lowFlagOn && lowOrbFade > 0.002;

  // Conservative 4-corner opacity check across the full-res footprint so cloud edges never drop high-cloud coverage.
  var minLowA = 0.0;
  var centerLowA = 0.0;
  if (lowEnabled) {
    let p00 = clamp(basePx, vec2i(0), maxPx);
    let p10 = clamp(basePx + vec2i(stride - 1, 0), vec2i(0), maxPx);
    let p01 = clamp(basePx + vec2i(0, stride - 1), vec2i(0), maxPx);
    let p11 = clamp(basePx + vec2i(stride - 1, stride - 1), vec2i(0), maxPx);
    let a00 = clamp(textureLoad(ucCloudLayerTex, p00, 0).a, 0.0, 1.0) * lowOrbFade;
    let a10 = clamp(textureLoad(ucCloudLayerTex, p10, 0).a, 0.0, 1.0) * lowOrbFade;
    let a01 = clamp(textureLoad(ucCloudLayerTex, p01, 0).a, 0.0, 1.0) * lowOrbFade;
    let a11 = clamp(textureLoad(ucCloudLayerTex, p11, 0).a, 0.0, 1.0) * lowOrbFade;
    minLowA = min(min(a00, a10), min(a01, a11));
    centerLowA = clamp(textureLoad(ucCloudLayerTex, pxCenter, 0).a, 0.0, 1.0) * lowOrbFade;
  }
  let minLowTrans = (1.0 - minLowA) * smoothstep(0.9992, 0.993, minLowA);
  let lowFullyOpaque = lowEnabled && minLowTrans <= 0.0002;
  if (lowFullyOpaque && uc.cameraUp.w < uc.shell.y) {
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

// Fast full-resolution scene composite consuming the offscreen back/front sky-shell MRT (static call graph omits ucShellEval).
@fragment fn ucSceneCompositePrepassMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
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
  let lowOrbFade = ucLowOrbitalFade();
  let lowEnabled = lowFlagOn && lowOrbFade > 0.002;
  let highActive = UC_ENABLE_HIGH && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && ucHighOrbitalFade() > 0.002;

  var cldL = vec3f(0.0);
  var cldA = 0.0;
  if (lowEnabled) {
    let cld = ucLoadSceneDenoisedCloud(px);
    cldL = cld.rgb * (uc.mieExtinction.w * lowOrbFade);
    cldA = clamp(cld.a, 0.0, 1.0) * lowOrbFade;
    if (cldA > 0.002 && hitsGround) {
      let cldFront = textureLoad(ucCloudFrontTex, px, 0).r;
      if (cldFront >= 0.0) {
        let depthVis = smoothstep(cldFront - 180.0, cldFront + 280.0, opaqueDistM);
        cldL *= depthVis;
        cldA *= depthVis;
      }
    }
  }

  let lowTrans = (1.0 - cldA) * smoothstep(0.9992, 0.993, cldA);
  let lowFullyOpaque = lowEnabled && lowTrans <= 0.0002;
  let useSkyShell = highActive && !(lowFullyOpaque && uc.cameraUp.w < uc.shell.y);

  var shBack = vec4f(0.0, 0.0, 0.0, 1.0);
  var shFront = vec4f(0.0, 0.0, 0.0, 1.0);
  var backT = 1.0;
  var frontT = 1.0;
  if (useSkyShell) {
    shBack = textureSampleLevel(ucSkyShellBackTex, ucClampLinear, uv, 0.0);
    shFront = textureSampleLevel(ucSkyShellFrontTex, ucClampLinear, uv, 0.0);
    backT = clamp(shBack.a, 0.0, 1.0);
    frontT = clamp(shFront.a, 0.0, 1.0);
  }

  // Skip the full-resolution dual-layer orbital planet shell whenever upper sky-shells + lower volumetric clouds
  // already jointly occlude >= 99.6% of the ray (mathematically < 0.5/255 luma contribution; eliminates 4-layer 36 km overlap).
  var cloudRgb = vec3f(0.0);
  var cloudTrans = 1.0;
  if (!lowFullyOpaque && (lowTrans * backT * frontT) > 0.004) {
    let skyL = ucSampleSkyView(dir).rgb;
    let globalCloud = ucEvalGlobalPlanetCloud(
      dir,
      hitsGround,
      opaqueDistM,
      skyL,
      lowFlagOn,
      uc.highFlags.y > 0.5
    );
    if (globalCloud.a > 0.001) {
      let ga = clamp(globalCloud.a, 0.0, 1.0);
      cloudRgb = globalCloud.rgb;
      cloudTrans = 1.0 - ga;
    }
  }

  if (useSkyShell) {
    cloudRgb = shBack.rgb + cloudRgb * backT;
    cloudTrans *= backT;
    if (lowEnabled && cldA > 0.0005) {
      cloudRgb = cldL + cloudRgb * lowTrans;
      cloudTrans *= lowTrans;
    }
    cloudRgb = shFront.rgb + cloudRgb * frontT;
    cloudTrans *= frontT;
  } else if (lowEnabled && cldA > 0.0005) {
    cloudRgb = cldL + cloudRgb * lowTrans;
    cloudTrans *= lowTrans;
  }

  let scaledRgb = clamp(max(vec3f(0.0), cloudRgb) * uc.ozoneExtinction.w, vec3f(0.0), vec3f(60000.0));
  return vec4f(scaledRgb, clamp(cloudTrans, 0.0, 1.0));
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
  let lowOrbFade = ucLowOrbitalFade();
  let lowEnabled = lowFlagOn && lowOrbFade > 0.002;
  let highActive = UC_ENABLE_HIGH && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && ucHighOrbitalFade() > 0.002;

  var cldL = vec3f(0.0);
  var cldA = 0.0;
  var cldFront = -1.0;
  if (lowEnabled) {
    let cld = ucLoadSceneDenoisedCloud(px);
    cldL = cld.rgb * (uc.mieExtinction.w * lowOrbFade);
    cldA = clamp(cld.a, 0.0, 1.0) * lowOrbFade;
    if (cldA > 0.002) {
      cldFront = textureLoad(ucCloudFrontTex, px, 0).r;
      if (hitsGround && cldFront >= 0.0) {
        let depthVis = smoothstep(cldFront - 180.0, cldFront + 280.0, opaqueDistM);
        cldL *= depthVis;
        cldA *= depthVis;
      }
    }
  }

  let lowTrans = (1.0 - cldA) * smoothstep(0.9992, 0.993, cldA);
  let lowFullyOpaque = lowEnabled && lowTrans <= 0.0002;
  let needHigh = highActive && !(lowFullyOpaque && uc.cameraUp.w < uc.shell.y);

  var cloudRgb = vec3f(0.0);
  var cloudTrans = 1.0;
  // Sample sky-view radiance and orbital cloud shells only when not completely occluded by the lower volumetric deck.
  var skyL = vec3f(0.0);
  if (!lowFullyOpaque || needHigh) {
    skyL = ucSampleSkyView(dir).rgb;
  }
  if (!lowFullyOpaque) {
    let globalCloud = ucEvalGlobalPlanetCloud(
      dir,
      hitsGround,
      opaqueDistM,
      skyL,
      lowFlagOn,
      uc.highFlags.y > 0.5
    );
    if (globalCloud.a > 0.001) {
      let ga = clamp(globalCloud.a, 0.0, 1.0);
      cloudRgb = globalCloud.rgb;
      cloudTrans = 1.0 - ga;
    }
  }

  if (needHigh) {
    let isLowTier = uc.phase.z > 2.5 && uc.marchA.x < 70.0;
    let lowOpaque = lowEnabled && lowTrans <= 0.002;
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
    var lowDone = !lowEnabled || cldA <= 0.0005;
    for (var k = 0u; k < 4u; k++) {
      let h = hits[k];
      if (h.dist < 0.0 || h.alpha <= 0.000005) {
        continue;
      }
      if (!lowDone && hasLowDepth && h.dist < cldFront) {
        cloudRgb = cldL + cloudRgb * lowTrans;
        cloudTrans *= lowTrans;
        lowDone = true;
      }
      cloudRgb = ucShellBlendOver(cloudRgb, h);
      cloudTrans *= clamp(1.0 - h.alpha, 0.0, 1.0);
    }
    if (!lowDone) {
      cloudRgb = cldL + cloudRgb * lowTrans;
      cloudTrans *= lowTrans;
    }
  } else if (lowEnabled && cldA > 0.0005) {
    cloudRgb = cldL + cloudRgb * lowTrans;
    cloudTrans *= lowTrans;
  }

  let scaledRgb = clamp(max(vec3f(0.0), cloudRgb) * uc.ozoneExtinction.w, vec3f(0.0), vec3f(60000.0));
  return vec4f(scaledRgb, clamp(cloudTrans, 0.0, 1.0));
}
