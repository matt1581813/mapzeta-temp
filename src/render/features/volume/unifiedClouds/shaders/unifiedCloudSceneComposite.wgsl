// Main-scene premultiplied cloud layer composite entry point (output target: rgba16float hdrSceneView).
// Concatenated after sceneDepthReconstruction.wgsl and unifiedCloudComposite.wgsl to reuse all orbital,
// curved-shell, and outer-rim denoising helpers with zero duplication.
// Binding budget: group(1) compositeMaterialLayout omits detail(3) and vdb(6) -> 13 textures;
// group(2) binds layer(0), front(1), and reverse-Z scene depth(3) -> 3 textures; total = 16.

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
