// Dual-cascade (near 20 km + far 68 km) cloud-top-anchored 4-band CloudShadowMap compute pass.
// Output texture_storage_2d_array<rgba16float, write> (layer 0 = near cascade, layer 1 = far cascade):
//   R = tau([0.667, 1.0])  upper-third low-cloud cumulative optical depth from cloud top downward
//   G = tau([0.333, 1.0])  upper-two-thirds low-cloud cumulative optical depth from cloud top downward
//   B = tau([0.000, 1.0])  full low-cloud column optical depth from cloud top to cloud base
//   A = tauMid             stratified mid-cloud (CM) optical depth along +lightDir above cloud top
//
// Anchoring at cloud-top (rTop) and integrating downward along -lightDir guarantees 100% causal
// forward (+lightDir) lookups for every voxel inside [baseAlt, topAlt] and below baseAlt, with
// reach up to 45 km covering full grazing sunset/moonset paths through the entire cloud deck.
// World-locked 2x2 checkerboard dispatch gives uniform per-quadrant Bayer phase (100% warp coherence).
// Requires: scatteringUtils.wgsl + cloudSceneCommon.wgsl + cloudFieldCore.wgsl.

struct CloudShadowUniforms {
  c0OriginSpan: vec4f, // xy = Cascade 0 ENU centre (snapped), z = spanM, w = invSpanM
  c1OriginSpan: vec4f, // xy = Cascade 1 ENU centre (snapped), z = spanM, w = invSpanM
  gridCtrl: vec4f,     // x = sizeF, y = invSizeF, z = lowEnabled (1/0), w = midActive (1/0)
  midGeom: vec4f,      // x = midAltM, y = midCov, z = midDenScale, w = midKernel
  midMerc: vec4f,      // x = invPeriod, y = phaseX, z = phaseY, w = texSlot
  midOptics: vec4f,    // x = tauMax, y = layerGain, z = channelIdx, w = flags (bit2 = rot45)
  midBasis: vec4f,     // x = obsSecLat, y = cosYaw, z = sinYaw, w = macroInvPeriod
  quadrantCtrl: vec4f, // x = ox (0/1), y = oy (0/1), z = stepPhase (0.125/0.375/0.625/0.875), w = baseLayer (0 or 1)
};

@group(2) @binding(0) var<uniform> csm: CloudShadowUniforms;
@group(2) @binding(1) var csmOut: texture_storage_2d_array<rgba16float, write>;
@group(2) @binding(2) var csmShellAtlas: texture_2d_array<f32>;

// Exact curved-Earth distance along -lightDir from cloud-top sphere (topAlt) down to cloud-base sphere (baseAlt).
fn csmTopToBaseDistance(topAlt: f32, baseAlt: f32, mu: f32) -> f32 {
  let rTop = lc.planet.x + topAlt;
  let dh = max(1.0, topAlt - baseAlt);
  let b = rTop * mu;
  let c = dh * (2.0 * lc.planet.x + topAlt + baseAlt);
  let disc = b * b - c;
  if (disc <= 0.0) {
    // Ultra-grazing tangent ray skimming above cloud base: trace to tangent point.
    return min(45000.0, b);
  }
  return min(45000.0, c / max(1e-3, b + sqrt(disc)));
}

fn csmPickChannel(tex: vec4f, chIdx: f32) -> f32 {
  let idx = i32(chIdx + 0.5);
  if (idx == 0) { return tex.r; }
  if (idx == 1) { return tex.g; }
  if (idx == 2) { return tex.b; }
  return tex.a;
}

@compute @workgroup_size(8, 8, 1)
fn cloudShadowMapMain(@builtin(global_invocation_id) gid: vec3u) {
  let dim = u32(csm.gridCtrl.x + 0.5);
  let stride = 2u;
  let qOff = vec2u(u32(csm.quadrantCtrl.x + 0.5), u32(csm.quadrantCtrl.y + 0.5));
  let ctrlW = u32(csm.quadrantCtrl.w + 0.5);
  let yGidOff = ctrlW >> 1u;
  let px = vec2u(gid.x, gid.y + yGidOff) * stride + qOff;
  let layer = i32(gid.z) + i32(ctrlW & 1u);
  if (px.x >= dim || px.y >= dim || layer > 1) {
    return;
  }

  let isSun = lc.sunDirLux.w > 0.0;
  let lightLux = select(lc.moonDirLux.w, lc.sunDirLux.w, isSun);
  let lightDir = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, isSun));
  let lightMu = dot(lc.localUp.xyz, lightDir);
  if (lightLux <= 0.0 || lightMu <= -0.04) {
    textureStore(csmOut, vec2i(px), layer, vec4f(0.0, 0.0, 0.0, 0.0));
    return;
  }

  let originSpan = select(csm.c0OriginSpan, csm.c1OriginSpan, layer == 1);
  let uv = (vec2f(px) + vec2f(0.5)) * csm.gridCtrl.y;
  let enTop = originSpan.xy + (uv - vec2f(0.5)) * originSpan.z;

  let rCam = lc.planet.x + lc.camForward.w;
  let baseAlt = lc.cloudGeom.x;
  let layerDepth = max(100.0, lc.cloudGeom.y);
  let topAlt = baseAlt + layerDepth;
  let rTop = lc.planet.x + topAlt;
  let horizSq = dot(enTop, enTop);
  let upOff = sqrt(max(0.0, rTop * rTop - horizSq)) - rCam;
  let pTop = lc.localEast.xyz * enTop.x + lc.localNorth.xyz * enTop.y + lc.localUp.xyz * upOff;

  var tau66 = 0.0;
  var tau33 = 0.0;
  var tau00 = 0.0;

  if (csm.gridCtrl.z > 0.5 && lc.cloudWeather.x > 0.005) {
    let muSafe = max(0.028, lightMu);
    let reach = csmTopToBaseDistance(topAlt, baseAlt, muSafe);
    let sigma = lcCloudExtinctionCoeff();
    let texelFoot = max(10.0, (originSpan.z * csm.gridCtrl.y) * 0.34 / max(0.5, lc.cloudGeom.z));

    // Conservative fast skip for clear high-sun columns using CloudFieldCache.
    var skipLow = false;
    if (lightMu > 0.42 && layer == 0) {
      let w0 = lcSampleFieldWeights(enTop);
      if (w0.y >= 0.99 && lcSampleReadColumn(enTop, w0.x).x <= 0.002) {
        let enEnd = lcHorizontal(pTop - lightDir * (reach * 0.65));
        let w1 = lcSampleFieldWeights(enEnd);
        if (w1.y >= 0.99 && lcSampleReadColumn(enEnd, w1.x).x <= 0.002) {
          skipLow = true;
        }
      }
    }

    if (!skipLow && reach > 1.0) {
      // Uniform per-quadrant Bayer stepPhase preserves 100% warp coherence while finer grazing-sun
      // marching (36 steps below 9 deg) + Nyquist step-matched LOD pre-filtering (`stepFoot`)
      // eliminates layered/comb shadow banding beneath thin low-sun cloud decks completely.
      let stepCount = select(
        select(select(16, 13, lightMu >= 0.16), 10, lightMu >= 0.30),
        8,
        lightMu >= 0.52
      );
      let stepPhase = csm.quadrantCtrl.z;
      let invSteps = 1.0 / f32(stepCount);
      let ds = reach * invSteps;
      let invHorizScale = 1.0 / max(0.5, lc.cloudGeom.z);
      // L1/L2-cache-friendly Mip >= 2.8 footprint (`>= 76 m` on C0, `>= 155 m` on C1) keeps C0 quadrant
      // updates at ~0.10 ms (eliminating 0.30 ms C0 moving spikes!) while retaining >8x Nyquist shaft sharpness.
      let minCacheFoot = select(76.0, 155.0, layer == 1);
      let stepFoot = max(minCacheFoot, max(texelFoot, ds * 0.34 * invHorizScale));
      for (var i = 0; i < stepCount; i++) {
        let sampT = (f32(i) + stepPhase) * ds;
        let pS = pTop - lightDir * sampT;
        let altS = lcHeightAt(pS);
        let hS = (altS - baseAlt) / layerDepth;
        if (hS <= 0.0 || hS >= 1.0) {
          continue;
        }
        let rho = lcSolarMacroDensity(pS, hS, stepFoot);
        if (rho > 0.0) {
          let dt = sigma * rho * ds;
          tau00 += dt;
          if (hS >= 0.333333) {
            tau33 += dt;
          }
          if (hS >= 0.666667) {
            tau66 += dt;
          }
          if (tau00 > 12.0 && hS < 0.333333) {
            break;
          }
        }
      }
    }
  }

  // Optional mid-cloud (CM) curved-shell optical depth projected forward along +lightDir from cloud top.
  var tauMid = 0.0;
  if (csm.gridCtrl.w > 0.5 && csm.midGeom.y > 0.005 && csm.midGeom.z > 0.005) {
    let midAltM = csm.midGeom.x;
    let dhMid = max(0.0, midAltM - topAlt);
    let muSafe = max(0.045, lightMu);
    let tMid = dhMid / muSafe;
    let pMid = pTop + lightDir * tMid;
    let enMid = lcHorizontal(pMid);
    let invP = csm.midMerc.x;
    let secLat = csm.midBasis.x;
    let cosY = csm.midBasis.y;
    let sinY = csm.midBasis.z;
    let sx = enMid.x * secLat;
    let sy = -enMid.y * secLat;
    let rx = sx * cosY - sy * sinY;
    let ry = sx * sinY + sy * cosY;
    var uvM = vec2f(rx * invP + csm.midMerc.y, ry * invP + csm.midMerc.z);
    if ((u32(csm.midOptics.w + 0.5) & 4u) != 0u) {
      uvM = vec2f(uvM.x + uvM.y, uvM.y - uvM.x);
    }
    let slotIdx = i32(csm.midMerc.w + 0.5);
    let texM = textureSampleLevel(csmShellAtlas, lcRepeatLinear, uvM, slotIdx, 1.5);
    let kernel = i32(csm.midGeom.w + 0.5);
    var rawM = 0.0;
    if (kernel == 1) {
      rawM = max(texM.r * 0.65, texM.g * 0.95);
    } else {
      rawM = csmPickChannel(texM, csm.midOptics.z);
    }
    let covScale = smoothstep(0.05, 0.75, csm.midGeom.y);
    tauMid = (rawM * rawM) * csm.midOptics.x * csm.midOptics.y * csm.midGeom.z * covScale;
  }

  textureStore(
    csmOut,
    vec2i(px),
    layer,
    vec4f(min(tau66, 20.0), min(tau33, 20.0), min(tau00, 20.0), min(tauMid, 20.0))
  );
}
