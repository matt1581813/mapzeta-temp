// Physically unified mid-altitude (CM 4.6-5.4 km) and high-altitude (CH 8.2-10.2 km)
// curved-shell cloud integrator and depth-sorted multi-layer merger.
//
// Executes at internal cloud resolution right after `cloudTemporalResolve`, leaving pure
// low-cloud `CloudTemporalHistory` completely uncontaminated and requiring zero changes or
// VGPR expansion in downstream `TemporalDisplayResolve` / `cloudHdrComposite.wgsl`.
//
// Requires prefix: scatteringUtils.wgsl + cloudSceneCommon.wgsl + sceneDepthReconstruction.wgsl.

const CH_SHELL_COUNT: u32 = 2u;
const CH_KERNEL_NONE: i32 = 0;
const CH_KERNEL_SYNOPTIC_MIXED: i32 = 1;
const CH_KERNEL_VOLUME_BANK: i32 = 2;
const CH_KERNEL_BACKLIT_WAVE: i32 = 3;
const CH_KERNEL_ICE_VEIL: i32 = 4;
const CH_KERNEL_FEATHERED_PLUMES: i32 = 5;

const CH_FLAG_VOLUME_MARCH: u32 = 1u;
const CH_FLAG_ICE_PHASE: u32 = 2u;
const CH_FLAG_ROT45: u32 = 4u;
const CH_FLAG_BANK_FLOOR: u32 = 8u;
const CH_FLAG_FAR_WEATHER_BREAK: u32 = 16u;
const CH_FLAG_READY: u32 = 32u;

struct CloudShellDesc {
  geom: vec4f,       // altitudeM, coverage [0..1], densityScale, kernelId
  scale: vec4f,      // invPeriodM, macroInvPeriodM, flagBits, texSlot (0 or 1)
  phaseMerc: vec4f,  // uFrac, vFrac, obsSecLat, curlAmpScale
  macroMerc: vec4f,  // macroUFrac, macroVFrac, gridNx, gridNy
  polarPhase: vec4f, // polarUFrac, polarVFrac, macroPolarUFrac, macroPolarVFrac
  optics: vec4f,     // tauScaleA, tauScaleB, tauScaleC, layerGain
  vertical: vec4f,   // sigmaM, shearMetres, minJetCurlM, channelIndex (0..3)
  macroCtrl: vec4f,  // macroSeed, bankFloorCut, softMu, maxAirMass
  veilCtrl: vec4f,   // veilTauCut, veilTauScale, grazingDamp, haloStrength
  phaseFn: vec4f,    // g1, g2, blend, shadowWeight
  ms: vec4f,         // msContrib, msOcc, msEcc, albedo
  morph: vec4f,      // shapeErosion, detailErosion, curlStrengthM, powderStrength
  lightGain: vec4f,  // msGain, skyGain, gndGain, duskChromaWeight
  sunGain: vec4f,    // directGainNight, directGainDay, reliefShadeLo, reliefShadeHi
  sunDusk: vec4f,    // rgb, reliefTauMax (w)
  sunDay: vec4f,     // rgb, selfOccRate (w)
  skyDusk: vec4f,    // rgb, skyVisFloor (w)
  skyDay: vec4f,     // rgb, bounceVis (w)
  moonCtrl: vec4f,   // moonGain, moonSkyGain, bandIndex (1=mid, 2=high), skyGain
  flowBasis: vec4f,  // cosYaw, sinYaw, 0, 0
};

struct CloudHighShellUniforms {
  shellFlags: vec4f,    // anyActive, activeCount, lowLayerEnabled, shaderTier (0=ref,1=ultra,2=high,3=med/low)
  earthGeo: vec4f,      // obsTanLatOverR, obsSecLat, pixelStride, camAltM
  shellBounds: vec4f,   // minShellBotM, maxShellTopM, lowBaseAltM, lowTopAltM
  shellViewport: vec4f, // shellW, shellH, 1/shellW, 1/shellH
  extraCtrl: vec4f,     // lowCoverage, 0, 0, 0
  shells: array<CloudShellDesc, 2>,
};

struct AtmosphereUniforms {
  radii: vec4f,
  rayleigh: vec4f,
  mieScatter: vec4f,
  mieExtinction: vec4f,
  absorption: vec4f,
  ozone: vec4f,
  groundAlbedo: vec4f,
  observer: vec4f,
  mapScale: vec4f,
  localUp: vec4f,
  localX: vec4f,
  localY: vec4f,
  sunDirectionLux: vec4f,
  sunColor: vec4f,
  moonDirectionLux: vec4f,
  moonColor: vec4f,
  viewport: vec4f,
  dispatch: vec4f,
  display: vec4f,
  colorBalance: vec4f,
  displayOptions: vec4f,
  background: vec4f,
  solarGlow: vec4f,
  aerialPerspective: vec4f,
  inverseProjection: mat4x4f,
  inverseViewRotation: mat4x4f,
};

const ATM_PI: f32 = 3.141592653589793;
struct AtmosphereRay { origin: vec3f, direction: vec3f, height: f32 };
struct AtmosphereSegment { entry: f32, end: f32, ground: bool };

// Group 1 uses binding(2) & binding(3) left free by cloudSceneCommon.wgsl (0,1,4,5,7 shared).
@group(1) @binding(2) var chShellAtlasArray: texture_2d_array<f32>;
@group(1) @binding(3) var<uniform> ch: CloudHighShellUniforms;

// Group 2: native MapZeta AtmosphereViewRenderer LUTs + Reverse-Z sceneDepth + skyView.
@group(2) @binding(0) var<uniform> atmosphere: AtmosphereUniforms;
@group(2) @binding(1) var aerialTexture: texture_3d<f32>;
@group(2) @binding(2) var aerialSampler: sampler;
@group(2) @binding(3) var sceneDepth: texture_depth_2d;
/* CLOUD_HORIZON_TEXTURE */
@group(2) @binding(5) var skyTexture: texture_2d<f32>;

// Group 3: pure low-cloud resolved frame (read) + unified composed cloud display & completeness buffers (write).
@group(3) @binding(0) var chLowColorTex: texture_2d<f32>;
@group(3) @binding(1) var chLowDistTex: texture_2d<f32>;
@group(3) @binding(2) var chComposedOut: texture_storage_2d</* CH_OUT_FORMAT */, write>;
@group(3) @binding(3) var chLowCompleteTex: texture_2d<f32>;
@group(3) @binding(4) var chComposedCompleteOut: texture_storage_2d<rgba8unorm, write>;
/* CH_FROXEL_BINDINGS */
/* CH_FROXEL_APPLY_FN */

/* ATM_HEIGHT */
/* ATM_RAY_INTERSECTIONS */
/* ATM_PIXEL_RAY */
/* ATM_VIEW_DISTANCE */
/* ATM_HORIZON_INFO */
/* ATM_HORIZON_MAPPING */
/* ATM_FINE_BOUNDS */
/* ATM_AERIAL_SAMPLING */
/* ATM_SKY_UV */
/* ATM_SKY_SAMPLE */
/* CLOUD_HORIZON_SAMPLING */
/* CLOUD_AERIAL_RESOLVE */

struct ChShellSample {
  tau: f32,
  muOff: f32,
  macroEnv: f32,
  det: f32,
};

struct ChShellHit {
  rad: vec3f,
  alpha: f32,
  dist: f32,
};

struct ChShellPair {
  h0: ChShellHit,
  h1: ChShellHit,
};

struct ChShadeResult {
  direct: vec3f,
  ambient: vec3f,
};

struct ChShadeRequest {
  valid: bool,
  surfD: vec3f,
  up: vec3f,
  hitDist: f32,
  hAltM: f32,
  viewMu: f32,
  tau: f32,
  muOff: f32,
  macroEnv: f32,
  aboveFrac: f32,
  det: f32,
  uvFlow: vec2f,
  curlMid: vec4f,
  alpha: f32,
  macroState: vec4f,
  jet: vec4f,
  litDirScale: f32,
  litAmbScale: f32,
};

fn chHasFlag(shell: CloudShellDesc, bit: u32) -> bool {
  return (u32(shell.scale.z + 0.5) & bit) != 0u;
}

fn chIsActive(shell: CloudShellDesc) -> bool {
  return chHasFlag(shell, CH_FLAG_READY) &&
    i32(shell.geom.w + 0.5) != CH_KERNEL_NONE &&
    shell.geom.y > 0.002 &&
    shell.geom.z > 0.002 &&
    shell.optics.w > 0.001;
}

fn chPickChannel(tex: vec4f, chIdx: f32) -> f32 {
  let c = i32(chIdx + 0.5);
  return select(select(select(tex.r, tex.g, c == 1), tex.b, c == 2), tex.a, c >= 3);
}

fn chPolarBlend(unitN: vec3f) -> f32 {
  return smoothstep(0.707, 0.848, abs(unitN.z));
}

fn chHeightDelta(relPos: vec3f) -> f32 {
  let r0 = lc.planet.x + lc.camForward.w;
  let invR0 = 1.0 / r0;
  let s = 2.0 * dot(lc.localUp.xyz, relPos) + dot(relPos, relPos) * invR0;
  let radicand = max(1e-6, 1.0 + s * invR0);
  return s / (1.0 + sqrt(radicand));
}

fn chUnitUpAt(relPos: vec3f) -> vec3f {
  let r0 = lc.planet.x + lc.camForward.w;
  return normalize(lc.localUp.xyz + relPos / r0);
}

fn chSurfaceDelta(relPos: vec3f, dh: f32) -> vec3f {
  let r0 = lc.planet.x + lc.camForward.w;
  let k = lc.planet.x / max(1.0, r0 + dh);
  return (relPos - lc.localUp.xyz * dh) * k;
}

fn chSampleSlot(texSlot: f32, uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(chShellAtlasArray, lcRepeatLinear, uv, select(0i, 1i, texSlot >= 0.5), lod);
}

fn chSampleTex(texSlot: f32, uvMerc: vec2f, uvPolar: vec2f, poleW: f32, lod: f32) -> vec4f {
  if (poleW <= 0.001) {
    return chSampleSlot(texSlot, uvMerc, lod);
  }
  if (poleW >= 0.999) {
    return chSampleSlot(texSlot, uvPolar, lod);
  }
  return mix(chSampleSlot(texSlot, uvMerc, lod), chSampleSlot(texSlot, uvPolar, lod), poleW);
}

fn chMercUv(surfD: vec3f, shell: CloudShellDesc) -> vec2f {
  let dE = dot(surfD, lc.localEast.xyz);
  let dS = -dot(surfD, lc.localNorth.xyz);
  let locScale = shell.phaseMerc.z * clamp(1.0 - 0.5 * ch.earthGeo.x * dS, 0.72, 1.38);
  return shell.phaseMerc.xy + mzRotate2(vec2f(dE, dS), shell.flowBasis.xy) * (locScale * shell.scale.x);
}

fn chPolarUv(surfD: vec3f, shell: CloudShellDesc) -> vec2f {
  return shell.polarPhase.xy + mzRotate2(surfD.xy, shell.flowBasis.xy) * shell.scale.x;
}

fn chMacroMercUv(surfD: vec3f, shell: CloudShellDesc) -> vec2f {
  let dE = dot(surfD, lc.localEast.xyz);
  let dS = -dot(surfD, lc.localNorth.xyz);
  let locScale = shell.phaseMerc.z * clamp(1.0 - 0.5 * ch.earthGeo.x * dS, 0.72, 1.38);
  return shell.macroMerc.xy + vec2f(dE, dS) * (locScale * shell.scale.y);
}

fn chEffectiveMacroUv(surfD: vec3f, shell: CloudShellDesc, poleW: f32) -> vec2f {
  if (poleW > 0.5) {
    return shell.polarPhase.zw + surfD.xy * shell.scale.y;
  }
  return chMacroMercUv(surfD, shell);
}

fn chEffectiveInvPeriod(shell: CloudShellDesc, poleW: f32) -> f32 {
  return shell.scale.x * mix(shell.phaseMerc.z, 1.0, poleW);
}

fn chMaybeRot45(uv: vec2f, rot45: bool) -> vec2f {
  return select(uv, vec2f(uv.x + uv.y, uv.y - uv.x), rot45);
}

// Analytical unit-integral vertical cloud CDFs/PDFs on u in [0, 1] (exact mass conservation).
fn chCdfIce(u: f32) -> f32 {
  let u2 = u * u;
  return u2 * u * (4.0 - 3.0 * u);
}

fn chPdfIce(u: f32) -> f32 {
  return 12.0 * u * u * (1.0 - u);
}

fn chCdfMid(u: f32) -> f32 {
  let u2 = u * u;
  return u2 * (4.5 - 5.0 * u + 1.5 * u2);
}

fn chPdfMid(u: f32) -> f32 {
  return 3.0 * u * (1.0 - u) * (3.0 - 2.0 * u);
}

fn chCdfSub(u: f32) -> f32 {
  return u * u * (3.0 - 2.0 * u);
}

fn chPdfSub(u: f32) -> f32 {
  return 6.0 * u * (1.0 - u);
}

fn chBandHalfThickM(shell: CloudShellDesc) -> f32 {
  let isIce = chHasFlag(shell, CH_FLAG_ICE_PHASE);
  let kernel = i32(shell.geom.w + 0.5);
  if (isIce) {
    return select(920.0, 1050.0, kernel == CH_KERNEL_FEATHERED_PLUMES);
  }
  if (kernel == CH_KERNEL_BACKLIT_WAVE) {
    return 680.0;
  }
  return clamp(max(820.0, shell.vertical.x * 14.0), 820.0, 960.0);
}

fn chFarFadeRange(camH: f32, shellH: f32) -> vec2f {
  let rBot = lc.planet.x;
  let dh = abs(camH - shellH);
  let geomHoriz = sqrt(max(1.0, 2.0 * rBot * max(dh, 2600.0)));
  let highCamW = smoothstep(2200.0, 9500.0, camH);
  // Surface/low-altitude cameras (< 2.2 km) fade mid/high shells smoothly into tropospheric horizon haze across
  // 42..112 km (eliminating 150..240 km 1-2 px foreshortened horizontal razor white/magenta lines on `28_sunny`,
  // `11_noon`, `26_near`, & `25_dawn`), while aerial/orbital cameras retain wide planetary horizon reach.
  let startM = mix(42000.0, clamp(geomHoriz * 0.36, 82000.0, 900000.0), highCamW);
  let endM = mix(112000.0, clamp(geomHoriz * 0.76, 195000.0, 1550000.0), highCamW);
  return vec2f(startM, max(startM + 42000.0, endM));
}

fn chShellPitch() -> f32 {
  return (2.0 * lc.camUp.w) * ch.shellViewport.w;
}

fn chShellRayDir(uv: vec2f) -> vec3f {
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  return normalize(
    lc.camForward.xyz +
    lc.camRight.xyz * (ndc.x * lc.camRight.w) +
    lc.camUp.xyz * (ndc.y * lc.camUp.w)
  );
}

fn chComputeLod(dist: f32, invPeriod: f32, viewMu: f32, texDims: f32, aaScale: f32) -> f32 {
  let baseLod = dist * invPeriod * (texDims / 1750.0);
  let effMu = max(0.024, viewMu);
  let nyqTexels = (dist * chShellPitch() * aaScale / effMu) * (invPeriod * texDims);
  return clamp(log2(max(max(baseLod, nyqTexels), 1.0)), 0.0, 8.5);
}

// Divergence-free periodic Rossby jet-stream flow + unit wind shear vector.
fn chJetStream(mUv: vec2f, curlMetres: f32) -> vec4f {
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

fn chCellHash3(cell: vec2i, period: vec2i, seed: f32) -> vec3f {
  let wx = ((cell.x % period.x) + period.x) % period.x;
  let wy = ((cell.y % period.y) + period.y) % period.y;
  let p = vec3f(f32(wx), f32(wy), seed);
  let q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  let d = q + dot(q, q.yzx + vec3f(33.33));
  return fract((d.xxy + d.yzz) * d.zyx);
}

fn chIssrWarp(mUv: vec2f, seed: f32, amp: f32) -> vec2f {
  let off = vec2f(seed * 0.13, seed * 0.29);
  let w0 = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, mUv * 1.15 + off, 2.5).rg - vec2f(0.5);
  let w1 = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, mUv * 3.25 - off * 1.7, 2.0).ba - vec2f(0.5);
  return (w0 * 1.18 + w1 * 0.24) * amp;
}

fn chIssrPatchField(mUv: vec2f, gridN: vec2f, seed: f32, warpAmp: f32) -> f32 {
  let period = vec2i(i32(gridN.x + 0.5), i32(gridN.y + 0.5));
  let p = (mUv + chIssrWarp(mUv, seed, warpAmp)) * gridN;
  let baseCell = vec2i(floor(p));
  let f = fract(p);

  var phi = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    let nearY = f.y - clamp(f.y, f32(dy) + 0.24, f32(dy) + 0.76);
    let ny2 = nearY * nearY;
    if (ny2 >= 1.12) {
      continue;
    }
    for (var dx = -1; dx <= 1; dx++) {
      let nearX = f.x - clamp(f.x, f32(dx) + 0.24, f32(dx) + 0.76);
      if (nearX * nearX + ny2 >= 1.12) {
        continue;
      }
      let cell = baseCell + vec2i(dx, dy);
      let h = chCellHash3(cell, period, seed);
      let center = vec2f(f32(dx), f32(dy)) + vec2f(0.24, 0.24) + h.xy * 0.52;
      let rel = f - center;
      if (dot(rel, rel) >= 1.15) {
        continue;
      }
      let h2 = chCellHash3(cell, period, seed + 17.3);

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

fn chPatchCoverageMask(phi: f32, cov: f32) -> f32 {
  if (cov <= 0.002) {
    return 0.0;
  }
  if (cov >= 0.95) {
    return 1.0;
  }
  let cNorm = clamp(cov / 0.95, 0.0, 1.0);
  let crit = mix(0.86, -0.08, select(0.0, pow(max(1e-6, cNorm), 0.88), cNorm > 0.0));
  let edgeW = mix(0.32, 0.46, cNorm);
  let mask = smoothstep(crit, crit + edgeW, phi);
  return mix(mask, 1.0, smoothstep(0.84, 0.95, cov));
}

fn chApplyPatchEnvelope3D(rawTau: f32, patchEnv: f32, tauNormScale: f32, detailFbm: f32) -> f32 {
  if (patchEnv >= 0.999) {
    return rawTau;
  }
  if (patchEnv <= 0.004 || rawTau <= 0.0) {
    return 0.0;
  }
  let normT = clamp(rawTau / max(0.05, tauNormScale), 0.0, 1.0);
  // Strictly proportional to `patchEnv` on the outer sky boundary (`patchEnv -> 0`) so `detailFbm` peaks
  // NEVER spawn detached 4-10 px white paint crumbs in clear blue sky (`19_noon`, `24_zenith`, `16_zenith`).
  let edgeZone = patchEnv * (1.0 - patchEnv) * 2.35;
  let wispShift = (detailFbm - 0.50) * 0.92 + (normT - 0.38) * 0.30;
  let organic = clamp(patchEnv + wispShift * edgeZone, 0.0, 1.0);
  let featherRaw = smoothstep(0.08, 0.96, organic);
  let feather = featherRaw * sqrt(max(1e-6, featherRaw));
  return rawTau * mix(feather, patchEnv, patchEnv * patchEnv * patchEnv * 0.42);
}

fn chSynopticMidState(mUv: vec2f, covMid: f32) -> vec4f {
  let phiMid = chIssrPatchField(mUv, vec2f(3.0, 4.0), 3.1, 0.125);
  let envMid = chPatchCoverageMask(phiMid, covMid);
  if (envMid <= 0.002) {
    return vec4f(0.0);
  }
  let sw = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, mUv * 0.72 + vec2f(0.17, 0.31), 3.6);
  let sw2 = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, mUv * 0.55 - vec2f(0.23, 0.11), 2.5);
  let frontBand = 0.5 + 0.5 * sin(mUv.y * 6.2831853 + (sw2.r - 0.5) * 2.4);
  let rawBank = smoothstep(0.38, 0.82, frontBand * 0.62 + sw.r * 0.50);
  let rawWave = smoothstep(0.56, 0.88, sw.g * 0.72 + (1.0 - frontBand) * 0.36) * (1.0 - smoothstep(0.22, 0.64, rawBank));
  let rawSea = max(0.18, 1.0 - rawBank * 0.72 - rawWave * 0.68);
  let invS = 1.0 / max(1e-4, rawSea + rawBank + rawWave);
  return vec4f(envMid, rawSea * invS, rawBank * invS, rawWave * invS);
}

fn chCirrusMoisture(mUv: vec2f) -> f32 {
  // Low-frequency aperiodic domain warp breaks parallel herringbone sine-wave periodicity (`29_sunny` bottom-right).
  let warpA = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, mUv * 0.61 + vec2f(0.29, 0.47), 2.8).rg - vec2f(0.5);
  let warpB = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, mUv * 0.93 - vec2f(0.17, 0.31), 2.2).rg - vec2f(0.5);
  let a = (mUv + warpA * 0.24 + warpB * 0.13) * 6.28318530718;
  let w1 = 0.5 + 0.5 * sin(a.x * 2.0 + a.y * 1.7 + 0.5 + 0.55 * sin(a.x * 1.8 - a.y * 2.7 + 1.1));
  let w2 = 0.5 + 0.5 * cos(a.x * 2.7 - a.y * 1.9 + 2.3 + 0.45 * sin(a.y * 2.6 + 0.4));
  let w3 = 0.5 + 0.5 * sin(a.x * 1.1 - a.y * 2.2 - 1.2);
  return clamp(w1 * 0.46 + w2 * 0.30 + w3 * 0.16 + (warpA.x + 0.5) * 0.08, 0.0, 1.0);
}

fn chSampleCurlMid(uvBase: vec2f, invPeriod: f32, hAltM: f32) -> vec4f {
  let effPeriod = 1.0 / max(1e-6, invPeriod);
  let nCurl = max(4.0, floor(effPeriod * (1.0 / 3200.0) + 0.5));
  let uv2 = uvBase * nCurl + vec2f(hAltM * 0.00017, -hAltM * 0.00013);
  let wn = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, uv2, 0.0);
  let fbm = wn.r * 0.52 + wn.g * 0.32 + wn.b * 0.16;
  return vec4f(wn.r * 2.0 - 1.0, wn.g * 2.0 - 1.0, wn.b * 2.0 - 1.0, fbm);
}

fn chMacroCurlUv(curlMid: vec4f, invPeriod: f32, foot: f32, detVal: f32) -> vec2f {
  if (detVal <= 0.005 || foot >= 140.0) {
    return vec2f(0.0);
  }
  let fade = (1.0 - smoothstep(42.0, 140.0, foot)) * detVal;
  let amp = clamp(150.0 * invPeriod, 0.0012, 0.0058) * fade;
  return curlMid.xy * amp;
}

fn chFarEdgeNoise(mUv: vec2f) -> f32 {
  let rg = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, mUv * 3.85 + vec2f(0.19, 0.43), 2.4).rg;
  return clamp(rg.x * 0.65 + rg.y * 0.35, 0.0, 1.0);
}

fn chDetail3D(
  uvFlow: vec2f,
  invPeriod: f32,
  hAltM: f32,
  foot: f32,
  curlMid: vec4f,
  isIce: bool,
  isUltraOrRef: bool,
  viewMu: f32
) -> vec2f {
  let w1 = 1.0 - smoothstep(32.0, 96.0, foot);
  if (w1 <= 0.005) {
    return vec2f(curlMid.w, 0.0);
  }
  let effPeriod = 1.0 / max(1e-6, invPeriod);
  let sz1 = select(920.0, 650.0, isIce);
  // Keep integer frequency strictly viewMu-independent so mid-elevation skies never exhibit concentric
  // integer-step UV tear rings! Use constant 2.6:1 flow-aligned anisotropy on ice clouds (`isIce`) so
  // zenith cirrus (`24_zenith`, `16_zenith`) forms crisp directional ice-crystal strands distinct from
  // cellular altocumulus (`!isIce`).
  let sx1 = select(3800.0, 5200.0, isIce);
  let sy1 = select(3800.0, 2250.0, isIce);
  let n1x = max(4.0, floor(effPeriod / sx1 + 0.5));
  let n1y = max(5.0, floor(effPeriod / sy1 + 0.5));
  // Restrained long-wavelength mares'-tail splay keeps cirrus ice streaks crisp and directional
  // across 75..88 deg zenith domes (`24_zenith`, `16_zenith`) instead of sinusoidal marble swirls.
  let macroAng = uvFlow * 6.2831853;
  let iceHookVeer = select(
    vec2f(0.0),
    vec2f(
      0.048 * sin(macroAng.x + 0.6 * cos(macroAng.y)),
      0.072 * sin(macroAng.x * 1.7 - macroAng.y + hAltM * 0.0011)
    ),
    isIce
  );
  let curlAmp3 = select(vec3f(0.044, 0.032, 0.020), vec3f(0.014, 0.018, 0.010), isIce);
  let uvw1 = vec3f(uvFlow.x * n1x + iceHookVeer.x, uvFlow.y * n1y + iceHookVeer.y, hAltM / sz1) + curlMid.xyz * curlAmp3;
  // Foreshortening-aware mip selection eliminates 50..130 km horizon grazing aliasing speckles (`25_dawn`
  // y=690..800 brick-red stipple band!) while keeping overhead & mid-elevation shells (`mip1 == 0`) crisp.
  let mip1 = clamp(log2(max(1.0, (foot / max(0.14, viewMu)) * 0.044)), 0.0, 3.6);
  let t1 = textureSampleLevel(lcCloudNoiseTex, lcRepeatLinear, uvw1, mip1);
  let s1Base = mzRemap(t1.r, 0.24, 0.86);
  let cellGap = clamp(1.0 - abs(t1.b - 0.50) * 2.2, 0.0, 1.0);
  let iceStreak = clamp(1.0 - abs(t1.g - 0.48) * 2.45, 0.0, 1.0);
  let s1Multi = select(
    clamp(s1Base * 0.58 + mzRemap(t1.g, 0.28, 0.80) * 0.24 + cellGap * 0.18, 0.0, 1.0),
    clamp(s1Base * 0.44 + iceStreak * 0.34 + mzRemap(t1.a, 0.22, 0.82) * 0.22, 0.0, 1.0),
    isIce
  );
  var fbm = s1Multi * 0.78 + curlMid.w * 0.22;

  if (isUltraOrRef) {
    let zenithSharpW = smoothstep(0.35, 0.76, viewMu);
    let w2Hi = mix(38.0, 86.0, zenithSharpW);
    let w2 = 1.0 - smoothstep(18.0, w2Hi, foot);
    if (w2 > 0.01) {
      let sx2 = select(1450.0, 1850.0, isIce);
      let sy2 = select(1020.0, 920.0, isIce);
      let sz2 = select(390.0, 270.0, isIce);
      let n2x = max(10.0, floor(effPeriod / sx2 + 0.5));
      let n2y = max(14.0, floor(effPeriod / sy2 + 0.5));
      let iceSplay2 = select(vec3f(0.058, 0.048, 0.042), vec3f(0.042, 0.052, 0.026), isIce);
      let iceRot2 = vec2f(uvFlow.x * 0.866 + uvFlow.y * 0.500, -uvFlow.x * 0.500 + uvFlow.y * 0.866);
      let uvw2 = select(
        vec3f(uvFlow.y * n2y + 0.37, uvFlow.x * n2x + 0.19, hAltM / sz2 + 0.53),
        vec3f(iceRot2.x * n2x + 0.19 + iceHookVeer.x * 1.25, iceRot2.y * n2y + 0.37 + iceHookVeer.y * 1.35, hAltM / sz2 + 0.53),
        isIce
      ) + curlMid.yzx * iceSplay2;
      let mip2 = clamp(mip1 + mix(0.55, 0.0, zenithSharpW), 0.0, 3.6);
      let t2 = textureSampleLevel(lcCloudNoiseTex, lcRepeatLinear, uvw2, mip2);
      let crossPinch = clamp(1.0 - abs(t2.g - 0.49) * 2.55, 0.0, 1.0);
      let s2 = clamp(mzRemap(t2.r, 0.26, 0.78) * 0.50 + mzRemap(t2.b, 0.26, 0.80) * 0.26 + crossPinch * 0.24, 0.0, 1.0);
      fbm = mix(fbm, fbm * mix(0.56, 0.44, zenithSharpW) + s2 * mix(0.44, 0.56, zenithSharpW), w2);
      // Native 1440p overhead 3rd micro-filament / floccus octave (`foot < 32 m`, `viewMu > 0.32`):
      // resolves fine 140 m anisotropic ice-crystal strands (`24_zenith`, `16_zenith`) and feathered
      // 290 m altocumulus floccus tufts (`19_noon`) without affecting horizon shells (`foot > 32 m`).
      let w3 = zenithSharpW * (1.0 - smoothstep(11.0, 32.0, foot));
      if (w3 > 0.01) {
        let sx3 = select(420.0, 820.0, isIce);
        let sy3 = select(340.0, 165.0, isIce);
        let sz3 = select(210.0, 150.0, isIce);
        let n3x = max(24.0, floor(effPeriod / sx3 + 0.5));
        let n3y = max(32.0, floor(effPeriod / sy3 + 0.5));
        let uvw3 = vec3f(uvFlow.x * n3x + 0.61, uvFlow.y * n3y + 0.23, hAltM / sz3 + 0.17)
                 + curlMid.zxy * select(vec3f(0.032), vec3f(0.010, 0.016, 0.008), isIce);
        let mip3 = clamp(log2(max(1.0, (foot / max(0.22, viewMu)) * 0.14)), 0.0, 3.2);
        let t3 = textureSampleLevel(lcCloudNoiseTex, lcRepeatLinear, uvw3, mip3);
        let fib3 = select(
          clamp(mzRemap(t3.r, 0.24, 0.80) * 0.62 + mzRemap(t3.g, 0.26, 0.78) * 0.38, 0.0, 1.0),
          clamp(mzRemap(t3.a, 0.22, 0.80) * 0.52 + (1.0 - abs(t3.g - 0.49) * 2.6) * 0.48, 0.0, 1.0),
          isIce
        );
        fbm = mix(fbm, fbm * 0.64 + fib3 * 0.36, w3);
      }
    }
  }
  return vec2f(clamp(mix(curlMid.w, fbm, w1), 0.0, 1.0), w1);
}

fn chApplyDetail3D(
  tauIn: f32,
  normRef: f32,
  detFbm: f32,
  detStrength: f32,
  detVal: f32,
  isIce: bool
) -> f32 {
  if (tauIn <= 0.0004 || detStrength <= 0.005 || detVal <= 0.005) {
    return tauIn;
  }
  let w = detStrength * detVal;
  let safeRef = max(0.06, normRef);
  let normT = clamp(tauIn / safeRef, 0.0, 1.0);
  let edgeMask = 1.0 - smoothstep(select(0.20, 0.14, isIce), select(0.95, 0.76, isIce), normT);
  let erodeAmp = select(0.84, 0.38, isIce) * w * edgeMask;
  let sculpted = mzRemap(normT, (1.0 - detFbm) * erodeAmp, 1.0) * safeRef;
  let baseT = select(sculpted, tauIn, normT >= 0.999);
  let coreMod = mix(1.0, mix(select(0.62, 0.78, isIce), select(1.32, 1.24, isIce), detFbm), w * select(0.84, 0.55, isIce));
  let iceVeilFloor = select(0.0, 0.026 * smoothstep(0.035, 0.12, tauIn), isIce);
  return max(iceVeilFloor, baseT * coreMod * (1.0 + 0.09 * w * edgeMask));
}

fn chEvalMacroState(shell: CloudShellDesc, mUv: vec2f, cov: f32) -> vec4f {
  let kernel = i32(shell.geom.w + 0.5);
  if (kernel == CH_KERNEL_SYNOPTIC_MIXED) {
    let syn = chSynopticMidState(mUv, cov);
    // Skip wasted Jet/Curl/3D-detail/atlas evaluation when all three synoptic species weights are zero.
    if (syn.y + syn.z + syn.w <= 1e-5) {
      return vec4f(0.0);
    }
    // Cheap 1-fetch weather harmonic prevents overhead +75 deg zenith from landing in an empty 50 km void
    // without paying a second 9-cell ISSR loop.
    let subW = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, mUv * 2.4 + vec2f(0.37, 0.61), 2.5).r;
    let envSub = chPatchCoverageMask(subW, cov);
    let envMix = max(syn.x, envSub * smoothstep(0.18, 0.52, cov) * 0.78);
    return vec4f(envMix, syn.yzw);
  }
  if (kernel == CH_KERNEL_FEATHERED_PLUMES) {
    return vec4f(1.0, 0.0, 0.0, 0.0);
  }
  var env = 1.0;
  if (cov < 0.95) {
    let phi = chIssrPatchField(mUv, shell.macroMerc.zw, shell.macroCtrl.x, 0.125);
    let subW = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, mUv * 2.6 + vec2f(0.41, 0.27), 2.5).g;
    let phiEff = mix(phi, max(phi, subW * 0.88), smoothstep(0.22, 0.62, cov) * 0.55);
    env = chPatchCoverageMask(phiEff, cov);
  }
  return vec4f(env, 0.0, 0.0, 0.0);
}

fn chEvalJet(shell: CloudShellDesc, mUv: vec2f) -> vec4f {
  let minCurl = shell.vertical.z;
  if (minCurl > 0.5 || shell.morph.z > 1.0) {
    let jet = chJetStream(mUv, max(shell.morph.z, minCurl));
    return vec4f(jet.xy * shell.phaseMerc.w, jet.zw);
  }
  return vec4f(0.0, 0.0, 1.0, 0.0);
}

// Invocation-private foreground low-cloud optical forward-scattering state:
// When mid/high cloud layers sit physically behind a translucent foreground low-cloud puff (`segEnter > gFgLowDist`),
// Mie forward multiple-scattering through foreground water droplets diffuses high-frequency background cirrus/altocumulus
// streaks so sharp 1024x576 horizontal lines never ghost unrealistically inside a 768x432 foreground cloud wisp.
var<private> gFgLowScatter: f32 = 0.0;
var<private> gFgLowDist: f32 = -1.0;
var<private> gFgBandScatter: f32 = 0.0;

fn chEvalDensity(
  shell: CloudShellDesc,
  surfD: vec3f,
  up: vec3f,
  hAltM: f32,
  dist: f32,
  viewMu: f32,
  isLowTier: bool,
  isUltraOrRef: bool,
  includeMicro: bool,
  jetIn: vec4f,
  macroStateIn: vec4f,
  curlIn: vec4f,
  hasCurl: bool,
  detIn: vec2f,
  hasDet: bool,
  reliefOverride: f32
) -> ChShellSample {
  let kernel = i32(shell.geom.w + 0.5);
  let cov = shell.geom.y;
  let denScale = shell.geom.z;
  let layerGain = shell.optics.w;
  if (kernel == CH_KERNEL_NONE || cov <= 0.002 || layerGain <= 0.001 || denScale <= 0.002) {
    return ChShellSample(0.0, 0.0, 0.0, 0.5);
  }
  let macroEnv = macroStateIn.x;
  if (macroEnv <= 0.002) {
    return ChShellSample(0.0, 0.0, 0.0, 0.5);
  }

  let isIce = chHasFlag(shell, CH_FLAG_ICE_PHASE);
  let poleW = chPolarBlend(up);
  let invPeriod = shell.scale.x;
  let effInvP = chEffectiveInvPeriod(shell, poleW);
  let texSlot = shell.scale.w;
  let texDims = f32(textureDimensions(chShellAtlasArray, 0).x);
  let isWaveKernel = kernel == CH_KERNEL_BACKLIT_WAVE;
  let pxStride = ch.earthGeo.z;
  let aaScale = select(1.00, 1.18, isWaveKernel) * pxStride;
  let rawLod = chComputeLod(dist, effInvP, viewMu, texDims, aaScale);
  let zenithCrispBias = select(0.0, -0.50 * smoothstep(0.28, 0.72, viewMu), u32(ch.shellFlags.w + 0.5) <= 1u);
  let grazingAaBias = (1.0 - smoothstep(0.03, 0.16, viewMu)) * smoothstep(26000.0, 74000.0, dist) * 0.75;
  let waveAaBias = select(0.0, smoothstep(2.0, 4.4, rawLod) * 0.25, isWaveKernel);
  let lod = clamp(rawLod + zenithCrispBias + waveAaBias + grazingAaBias + 1.15 * gFgBandScatter, 0.0, 8.5);

  let uv0 = chMercUv(surfD, shell);
  let uv0P = chPolarUv(surfD, shell);
  let mUv = chEffectiveMacroUv(surfD, shell, poleW);
  let uvFlow = uv0 + jetIn.xy;
  let uvFlowP = uv0P + jetIn.xy;
  let uvDetail = select(uvFlow, uvFlowP, poleW > 0.5);
  let foot = (dist * chShellPitch() * select(1.0, 1.35, isWaveKernel) * pxStride) / max(select(0.08, 0.045, isWaveKernel), viewMu);
  let detVal = clamp(shell.morph.y, 0.0, 1.0);

  let detDistFadeLoc = (1.0 - smoothstep(105.0, 195.0, foot)) * (1.0 - 0.48 * gFgBandScatter);
  var curlLoc = curlIn;
  if (includeMicro && !isLowTier && !hasCurl && (detVal > 0.01 || macroEnv < 0.995) && detDistFadeLoc > 0.005) {
    curlLoc = chSampleCurlMid(uvDetail, invPeriod, hAltM);
  }
  var detFbm = 0.50;
  var detStr = 0.0;
  if (hasDet) {
    detFbm = detIn.x;
    detStr = detIn.y;
  } else {
    var farEdgeLoc = 0.50;
    if (macroEnv < 0.995 || detDistFadeLoc < 0.999) {
      farEdgeLoc = chFarEdgeNoise(mUv);
    }
    detFbm = farEdgeLoc;
    if (includeMicro && !isLowTier && detDistFadeLoc > 0.005) {
      if (detVal > 0.01) {
        if (isUltraOrRef || foot < 92.0) {
          let dInfo = chDetail3D(uvDetail, invPeriod, hAltM, foot, curlLoc, isIce, isUltraOrRef, viewMu);
          detFbm = mix(farEdgeLoc, dInfo.x, detDistFadeLoc);
          detStr = dInfo.y * detDistFadeLoc;
        } else {
          detFbm = mix(farEdgeLoc, curlLoc.w, detDistFadeLoc);
        }
      } else if (macroEnv < 0.995) {
        detFbm = mix(farEdgeLoc, curlLoc.w, detDistFadeLoc);
      }
    }
  }

  let isSilkIce = isIce && kernel == CH_KERNEL_ICE_VEIL && shell.macroCtrl.y > 0.01;
  let bankCurlCalm = select(select(1.0, 0.24, isSilkIce), 0.10, !isIce && kernel == CH_KERNEL_VOLUME_BANK);
  let curlUv = select(
    vec2f(0.0),
    chMacroCurlUv(curlLoc, invPeriod, foot, detVal * shell.phaseMerc.w * bankCurlCalm),
    includeMicro && !isLowTier && detVal > 0.01
  );
  let uvSamp = uvFlow + curlUv;
  let uvSampP = uvFlowP + curlUv;
  let rot45 = chHasFlag(shell, CH_FLAG_ROT45);
  let tex = chSampleTex(texSlot, chMaybeRot45(uvSamp, rot45), chMaybeRot45(uvSampP, rot45), poleW, lod);

  if (kernel == CH_KERNEL_SYNOPTIC_MIXED) {
    let wSea = macroStateIn.y;
    let wBank = macroStateIn.z;
    let wWave = macroStateIn.w;
    let seaRaw = max(0.0, (tex.r * tex.r) * shell.optics.x - 0.008);
    // Feathered 3D altocumulus floccus sculpting (`19_noon`, `24_zenith`): wide remap + strong 3D detail erosion
    // dissolves hard binary 2D amoeba islands into soft translucent cellular cotton puffs.
    let bankFloor = shell.macroCtrl.y * 0.68 + (1.0 - macroEnv) * 0.10;
    let gSculpt = mzRemap(tex.g * 0.68 + (detFbm - 0.46) * (0.64 * max(0.35, detStr)), bankFloor * 0.76, 1.22);
    let bankRaw = pow(max(1e-6, gSculpt), 1.65) * shell.optics.y * 0.92;
    var waveRaw = 0.0;
    if (wWave > 0.0005) {
      let wLod = min(8.5, lod + 1.15);
      let texW = chSampleTex(texSlot, uvSamp * 2.0, uvSampP * 2.0, poleW, wLod).b;
      let farSoftW = smoothstep(3.6, 6.2, wLod);
      let wLo = mix(0.22, 0.14, farSoftW);
      let wHi = mix(0.68, 0.84, farSoftW);
      let wSculpt = mzRemap(texW + (detFbm - 0.48) * 0.16 * detStr * (1.0 - farSoftW), wLo, wHi);
      let wFade = smoothstep(0.0005, 0.08, wWave);
      waveRaw = (wSculpt * wSculpt * (3.0 - 2.0 * wSculpt)) * shell.optics.z * 1.14 * wFade;
    }
    let combined = (seaRaw * wSea + bankRaw * wBank + waveRaw * wWave) * layerGain;
    let normRef = (shell.optics.x * 0.55 * wSea + shell.optics.y * 1.05 * wBank + shell.optics.z * 0.65 * wWave) * layerGain;
    var tauOut = chApplyPatchEnvelope3D(combined, macroEnv, normRef, detFbm);
    if (includeMicro && !isLowTier && detVal > 0.01 && tauOut > 0.0004) {
      tauOut = chApplyDetail3D(tauOut, normRef * 0.92, detFbm, detStr, detVal, false);
    }
    var localRel = reliefOverride;
    if (localRel < -10.0) {
      let loMix = tex.r * wSea + tex.g * wBank * 1.15 + tex.b * wWave * 0.65;
      localRel = clamp(loMix * 1.75 - 0.58, -1.0, 1.0);
    }
    let rel = clamp(localRel + (detFbm - 0.50) * 0.54 * detStr * detVal, -1.0, 1.0);
    let zenBoostSyn = mix(1.0, 1.06, smoothstep(0.26, 0.86, viewMu));
    return ChShellSample(max(0.0, tauOut * denScale * zenBoostSyn), rel, macroEnv, detFbm);
  }

  if (kernel == CH_KERNEL_FEATHERED_PLUMES) {
    let synRHi = chCirrusMoisture(mUv * 0.55 + vec2f(0.14, 0.29));
    let synSpan = smoothstep(0.0, 0.20, cov) * (1.0 - smoothstep(0.84, 1.0, cov));
    let covLoc = clamp(cov + (synRHi - 0.50) * 0.30 * synSpan, 0.0, 1.0);
    let shearOff = jetIn.zw * (82.0 * invPeriod);
    var rRaw = tex.r;
    var gRaw = tex.g;
    let needRSh = includeMicro && !isLowTier && rRaw > 0.025;
    let needGSh = includeMicro && !isLowTier && gRaw > 0.025 && covLoc > 0.28;
    if (needRSh || needGSh) {
      let shTex = chSampleTex(texSlot, uvSamp + shearOff, uvSampP + shearOff, poleW, lod);
      if (needRSh) {
        rRaw = mix(rRaw, max(rRaw, shTex.r * 0.85), 0.28);
      }
      if (needGSh) {
        gRaw = mix(gRaw, max(gRaw, shTex.g * 0.85), 0.28);
      }
    }
    let rGrown = mzRemap(rRaw, mix(0.46, 0.0, smoothstep(0.04, 0.36, covLoc)), 1.0) * smoothstep(0.01, 0.14, covLoc);
    let spine1Tau = (rGrown * rGrown) * shell.optics.x * layerGain;
    let gGrown = mzRemap(gRaw, mix(0.52, 0.0, smoothstep(0.32, 0.68, covLoc)), 1.0) * smoothstep(0.28, 0.44, covLoc);
    let spine2Tau = (gGrown * gGrown) * shell.optics.y * layerGain;
    var spineTau = max(spine1Tau, spine2Tau) + min(spine1Tau, spine2Tau) * 0.25;

    let vGrowBase = smoothstep(0.34, 0.86, covLoc);
    let veilGrow = select(0.0, pow(max(1e-6, vGrowBase), 1.35), vGrowBase > 0.0);
    let pfBase = smoothstep(0.78, 1.0, covLoc);
    let preFrontW = select(0.0, pow(max(1e-6, pfBase), 1.75), pfBase > 0.0);
    var veilTau = (tex.b * tex.b) * shell.optics.z * layerGain * veilGrow +
      preFrontW * (shell.optics.z * 1.45 * layerGain) * (0.55 + 0.45 * tex.b);
    if (dist > 34000.0) {
      let farH = chCirrusMoisture(mUv * 1.15 + vec2f(0.29, 0.57));
      let farW = smoothstep(34000.0, 96000.0, dist);
      spineTau *= mix(1.0, 0.42 + 0.78 * farH, farW * 0.74) * mix(1.0, 0.70, farW);
      veilTau *= mix(1.0, 0.68 + 0.48 * farH, farW * 0.58);
    }
    if (includeMicro && !isLowTier && detVal > 0.01) {
      spineTau *= mix(1.0, mix(0.78, 1.26, detFbm), detStr * detVal * 0.52);
      veilTau *= mix(1.0, mix(0.92, 1.08, detFbm), detStr * detVal * 0.24);
    }
    let tauCirrus = (spineTau + veilTau) * macroEnv;
    let reliefCir = (clamp((tex.a - 0.20) * 1.25, 0.0, 1.0) - 0.5) * 2.0;
    let rel = clamp(reliefCir + (detFbm - 0.50) * 0.28 * detStr * detVal, -1.0, 1.0);
    return ChShellSample(max(0.0, tauCirrus * denScale), rel, macroEnv, detFbm);
  }

  // Single-channel kernels: volumeBank, backlitWave, iceVeil.
  let tauMax = shell.optics.x;
  let rawCh = chPickChannel(tex, shell.vertical.w);
  let useSilkCurve = kernel == CH_KERNEL_ICE_VEIL && shell.macroCtrl.y > 0.01;
  var tauBase: f32;
  var normRef: f32;
  var baseRel: f32;
  if (useSilkCurve) {
    let silkBase = smoothstep(0.05, 0.70, rawCh);
    let aNorm = clamp((rawCh - max(0.10, shell.macroCtrl.y * 0.65)) * 1.18, 0.0, 1.0);
    let rawVeil = (0.20 * silkBase * silkBase + 0.80 * (aNorm * aNorm) * smoothstep(0.04, 0.68, aNorm)) * tauMax;
    let vNorm = clamp(rawVeil / 0.22, 0.0, 2.0);
    tauBase = select(0.0, pow(max(1e-6, vNorm), 1.08), vNorm > 0.0) * 0.24 * layerGain;
    normRef = 0.22 * layerGain;
    baseRel = select(clamp(silkBase * 1.35 - 0.45, -1.0, 1.0), reliefOverride, reliefOverride >= -10.0);
  } else {
    tauBase = (rawCh * rawCh) * tauMax * layerGain;
    normRef = tauMax * layerGain * 0.72;
    baseRel = select((tex.b - 0.5) * 2.0, reliefOverride, reliefOverride >= -10.0);
  }

  if (chHasFlag(shell, CH_FLAG_FAR_WEATHER_BREAK) && dist > 16000.0) {
    let wSamp = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, mUv, clamp(lod * 0.4 + 2.4, 2.4, 5.8));
    let synVal = wSamp.r * 0.62 + wSamp.g * 0.38;
    let farW = smoothstep(16000.0, 52000.0, dist);
    tauBase *= mix(1.0, 0.78 + 0.44 * synVal, farW * 0.68);
  }

  let isWave = kernel == CH_KERNEL_BACKLIT_WAVE;
  if (macroEnv < 0.999 && !isWave) {
    var edgeSrc = tauBase;
    if (chHasFlag(shell, CH_FLAG_BANK_FLOOR)) {
      let rawSupport = smoothstep(0.05, 0.24, rawCh);
      let bankEdge = mzRemap(rawCh + (detFbm - 0.48) * 0.12 * detStr * rawSupport, shell.macroCtrl.y * (1.0 - macroEnv), 1.0);
      edgeSrc = (bankEdge * bankEdge) * smoothstep(0.02, 0.14, rawCh) * tauMax * layerGain;
    }
    tauBase = chApplyPatchEnvelope3D(edgeSrc, macroEnv, normRef, detFbm);
  }
  // Overhead zenith mip-coherence gate (`16_zenith`): dissolves isolated 4-22 px detached specks
  // around `altocumulusFrontal` borders regardless of `macroEnv` while keeping coherent banks crisp.
  if (!isIce && chHasFlag(shell, CH_FLAG_BANK_FLOOR) && viewMu > 0.35 && tauBase > 0.0004) {
    let blurTex = chSampleTex(texSlot, chMaybeRot45(uvSamp, rot45), chMaybeRot45(uvSampP, rot45), poleW, min(8.5, lod + 3.6));
    let blurCh = chPickChannel(blurTex, shell.vertical.w);
    let cohW = smoothstep(0.28, 0.54, blurCh);
    tauBase *= mix(1.0, cohW * cohW, smoothstep(0.35, 0.68, viewMu));
  }

  if (includeMicro && !isLowTier && detVal > 0.01 && tauBase > 0.0004) {
    if (isWave) {
      tauBase *= mix(1.0, mix(0.84, 1.20, detFbm), detStr * detVal * 0.58);
    } else if (useSilkCurve) {
      // Keep ice-crystal cirrus edges silky & feathery instead of hard-eroded binary confetti scraps.
      tauBase *= mix(1.0, mix(0.68, 1.24, detFbm), detStr * detVal * 0.65);
    } else {
      tauBase = chApplyDetail3D(tauBase, normRef * 0.94, detFbm, detStr, detVal, isIce);
    }
  }
  // Keep overhead zenith cirrus gossamer & translucent (`0.42`) so sculpted 3D cobblestone altocumulus
  // puffs underneath shine clearly through deep blue sky (neither 45-deg streaks nor oil-marble swirls).
  let zenIceGossamer = mix(1.0, 0.42, smoothstep(0.42, 0.86, viewMu));
  let zenBoost = select(mix(1.0, 1.18, smoothstep(0.26, 0.86, viewMu)), zenIceGossamer, isIce);
  let fgMicroKeep = 1.0 - 0.48 * gFgBandScatter;
  // Fade 1150m/589m cellular cobblestone modulation smoothly before grazing horizon Nyquist collapse
  // (`viewMu < 0.24` or `dist > 28..48 km`), eliminating `25_dawn` y=690..790 brick-red horizon stipple
  // speckles while keeping overhead & mid-elevation altocumulus cobblestone puffs crisp (-0.08 ms on horizon scenes!).
  let cobbleNyquist = smoothstep(0.16, 0.32, viewMu) * (1.0 - smoothstep(22000.0, 42000.0, dist)) * smoothstep(0.12, 0.48, macroEnv);
  let fgMicroEff = fgMicroKeep * cobbleNyquist * smoothstep(0.014, 0.085, tauBase);
  if (!isIce && kernel == CH_KERNEL_VOLUME_BANK && includeMicro && !isLowTier && fgMicroEff > 0.04 && tauBase > 0.0004) {
    let uvIso = select(uv0, uv0P, poleW > 0.5);
    let nCell = max(18.0, floor((1.0 / max(1e-6, invPeriod)) / 1150.0 + 0.5));
    let cUv1 = uvIso * nCell;
    let cUv2 = vec2f(cUv1.x * 0.80 - cUv1.y * 0.60, cUv1.x * 0.60 + cUv1.y * 0.80) * 1.95 + vec2f(0.37, 0.61);
    let cTex1 = textureSampleLevel(lcCloudNoiseTex, lcRepeatLinear, vec3f(cUv1, hAltM * 0.00035), clamp(lod * 0.45, 0.0, 3.2));
    let cTex2 = textureSampleLevel(lcCloudNoiseTex, lcRepeatLinear, vec3f(cUv2, hAltM * 0.00055), clamp(lod * 0.52, 0.0, 3.4));
    let cobble = smoothstep(0.14, 0.88, cTex1.r * 0.56 + cTex2.r * 0.28 + cTex1.g * 0.16);
    let zenCellW = smoothstep(0.24, 0.72, viewMu);
    let cellMod = mix(1.0, mix(mix(0.54, 1.24, cobble), mix(0.28, 1.36, cobble), zenCellW), fgMicroEff);
    tauBase *= cellMod;
    baseRel = clamp(baseRel * mix(1.0, mix(0.52, 0.24, zenCellW), fgMicroEff) + (cobble - 0.48) * 1.45 * fgMicroEff, -1.0, 1.0);
  }
  // Break uniform overhead cirrusJet bands softly with directional un-curled streaks (crisp filaments at zenith!).
  if (isSilkIce && includeMicro && !isLowTier && fgMicroKeep > 0.18 && viewMu > 0.35 && tauBase > 0.0002) {
    let zenCirW = smoothstep(0.38, 0.84, viewMu) * fgMicroKeep;
    let uvIsoC = select(uv0, uv0P, poleW > 0.5);
    let nC = max(6.0, floor((1.0 / max(1e-6, invPeriod)) / 5200.0 + 0.5));
    // Fixed constant 2.2:1 jet-aligned streak ratio (no viewMu inside floor!) yields crisp directional zenith cirrus.
    let nCx = nC;
    let nCy = floor(nC * 1.75 + 0.5);
    let uvRotC = vec2f(uvIsoC.x * 0.9135 - uvIsoC.y * 0.4067, uvIsoC.x * 0.4067 + uvIsoC.y * 0.9135);
    let cBreak = textureSampleLevel(lcCloudNoiseTex, lcRepeatLinear, vec3f(uvRotC.x * nCx, uvRotC.y * nCy, hAltM * 0.00028), clamp(lod * 0.35, 0.0, 2.8));
    let wispGate = smoothstep(0.22, 0.80, cBreak.r * 0.62 + cBreak.g * 0.38);
    tauBase *= mix(1.0, mix(0.14, 1.28, wispGate), zenCirW * 0.80);
  }
  let rel = clamp(baseRel + (detFbm - 0.50) * 0.40 * detStr * detVal, -1.0, 1.0);
  return ChShellSample(max(0.0, tauBase * denScale * zenBoost), rel, macroEnv, detFbm);
}

// Altitude-dependent geometric Earth-horizon twilight envelope (natural afterglow lag between CM and CH).
fn chSolarTwilight(hKm: f32, muL: f32) -> f32 {
  let dipMu = -sqrt(max(0.0, 2.0 * hKm / max(1.0, lc.planet.x * 0.001)));
  let geomTw = smoothstep(-0.014, 0.088, muL - dipMu);
  let lowSunSoft = mix(0.55, 1.0, smoothstep(-0.01, 0.22, muL));
  return geomTw * lowSunSoft;
}

// Lower-hemisphere albedo blending ground albedo with sunlit low-cloud tops.
fn chLowerAlbedo(hAltM: f32) -> vec3f {
  let lowCov = clamp(ch.extraCtrl.x, 0.0, 1.0);
  let lowWeight = select(0.0, lowCov * 0.72, ch.shellFlags.z > 0.5 && hAltM > ch.shellBounds.z);
  return mix(lc.groundAlbedo.rgb, vec3f(0.62, 0.61, 0.60), lowWeight);
}

// Single-tap transmittance through upper CH ice shell onto CM layer.
fn chUpperIceTransmittance(relPos: vec3f, hM: f32, up: vec3f, lDir: vec3f) -> f32 {
  let upper = ch.shells[1];
  if (!chIsActive(upper)) {
    return 1.0;
  }
  let hShell = upper.geom.x;
  let muL = dot(up, lDir);
  let sunGate = smoothstep(-0.025, 0.055, muL);
  if (hM >= hShell - 120.0 || sunGate <= 0.002) {
    return 1.0;
  }
  let dtSun = min((hShell - hM) / max(0.16, muL), 65000.0);
  let pSh = relPos + lDir * dtSun;
  let shUp = chUnitUpAt(pSh);
  let shPoleW = chPolarBlend(shUp);
  let shSurfD = chSurfaceDelta(pSh, hShell - lc.camForward.w);
  let uv0 = chMercUv(shSurfD, upper);
  let uv0P = chPolarUv(shSurfD, upper);
  let rot45 = chHasFlag(upper, CH_FLAG_ROT45);
  let tex = chSampleTex(
    upper.scale.w,
    chMaybeRot45(uv0, rot45),
    chMaybeRot45(uv0P, rot45),
    shPoleW,
    4.2
  );
  let chVal = chPickChannel(tex, upper.vertical.w);
  let tau = (chVal * chVal) * upper.optics.x * upper.geom.z * upper.optics.w * upper.geom.y * 0.46;
  let airSun = min(1.0 / sqrt(muL * muL + 0.05), 3.8);
  return mix(1.0, clamp(exp(-tau * airSun * 1.18), 0.34, 1.0), sunGate);
}

// Physically unified aerial perspective using MapZeta's native AtmosphereViewRenderer 3D aerial/horizon LUT
// + soft 2-point Gauss-Legendre path transmittance + native skyView tail beyond AP range.
fn chApplyAerial(
  uv: vec2f,
  dir: vec3f,
  hitDist: f32,
  premulCloudL: vec3f,
  alpha: f32
) -> vec3f {
  let distKm = max(0.0, hitDist * 0.001);
  if (distKm <= 0.02) {
    return premulCloudL;
  }
  let viewDist = max(0.0, hitDist * max(0.05, dot(dir, lc.camForward.xyz)));
  let ap = atm_aerialResolved(clamp(uv, vec2f(0.0), vec2f(1.0)), viewDist);
  let apNear = max(vec3f(0.0), ap.rgb * 65536.0);

  let h0 = max(0.0, lcHeightAt(dir * (hitDist * 0.211324865)) * 0.001);
  let h1 = max(0.0, lcHeightAt(dir * (hitDist * 0.788675135)) * 0.001);
  let extExact = (lcAtmExtinction(lcAtmDensity(h0)) + lcAtmExtinction(lcAtmDensity(h1))) * 0.5;
  let extLuma = mzLuma(extExact);
  let extSoft = mix(extExact, vec3f(extLuma), smoothstep(22.0, 88.0, distKm) * 0.46);
  let specT = exp(-extSoft * distKm);

  var inScat = apNear;
  let maxApM = max(1000.0, atmosphere.aerialPerspective.x);
  if (viewDist > maxApM) {
    let atmRay = atm_pixelRay(clamp(uv, vec2f(0.0), vec2f(1.0)));
    let skyL = max(vec3f(0.0), atm_skySample(atm_skyUv(atmRay, uv)).rgb * 65536.0);
    let remKm = (viewDist - maxApM) * 0.001;
    let farFrac = 1.0 - exp(-extLuma * remKm * 1.12);
    inScat = mix(apNear, skyL, clamp(farFrac, 0.0, 0.96));
  }
  return max(vec3f(0.0), premulCloudL * specT + inScat * alpha);
}

fn chShadeSplit(
  shell: CloudShellDesc,
  req: ChShadeRequest,
  dir: vec3f,
  isLowTier: bool,
  isUltraOrRef: bool,
  camAbove: bool,
  aboveTrans: f32
) -> ChShadeResult {
  let hKm = max(0.0, req.hAltM * 0.001);
  let isIce = chHasFlag(shell, CH_FLAG_ICE_PHASE);
  let powderVal = clamp(shell.morph.w, 0.0, 1.0);
  let msGain = clamp(shell.lightGain.x, 0.2, 2.0);
  let skyGain = clamp(shell.lightGain.y, 0.2, 2.5);
  let gndGain = clamp(shell.lightGain.z, 0.0, 2.5);
  let g1 = shell.phaseFn.x;
  let g2 = shell.phaseFn.y;
  let pBlend = shell.phaseFn.z;
  let shadowW = shell.phaseFn.w;
  let msContrib = shell.ms.x * msGain;
  let msOcc = shell.ms.y;
  let msEcc = shell.ms.z;
  let albedo = shell.ms.w;
  let sigmaM = shell.vertical.x;

  var radDirect = vec3f(0.0);
  var radAmbient = vec3f(0.0);

  if (lc.sunDirLux.w > 0.0) {
    let lDir = lc.sunDirLux.xyz;
    let muL = dot(req.up, lDir);
    let cosT = dot(dir, lDir);
    let lightT = lcSampleTransmittance(hKm, muL);
    let sunCol = lc.sunColor.rgb * lc.sunDirLux.w;

    if (any(lightT > vec3f(1e-6))) {
      let airMassL = min(1.0 / sqrt(muL * muL + 0.024), 5.6);
      var tauSun = req.tau * req.aboveFrac * airMassL * max(0.18, shadowW);
      var reliefSlope = 0.0;

      let shadowFootFade = (1.0 - smoothstep(82000.0, 110000.0, req.hitDist))
                         * (1.0 - smoothstep(42.0, 62.0, req.hitDist * chShellPitch()));
      let lHoriz = lDir - req.up * muL;
      let lhLen = length(lHoriz);
      let allowShadowTap = !isLowTier && shadowW > 0.01 && shadowFootFade > 0.02
                         && (isUltraOrRef || (!isIce && req.tau > 0.04));
      if (allowShadowTap && lhLen > 1e-4) {
        let lHDir = lHoriz / lhLen;
        let domeM = sigmaM * 1.45;
        let stepH = clamp(sigmaM / max(0.16, abs(muL)), 34.0, 880.0);
        let sinElev = max(0.10, muL);
        let tapCount = select(1u, select(2u, 1u, (camAbove && req.hitDist > 18000.0) || (isIce && req.tau < 0.35)), isUltraOrRef);
        var upstreamTau = 0.0;
        var s1MuOff = req.muOff;
        var s1Tau = req.tau;
        for (var st = 0u; st < tapCount; st++) {
          let isFirst = st == 0u;
          let dTap = stepH * select(5.2, 1.8, isFirst);
          let sTap = chEvalDensity(
            shell, req.surfD + lHDir * dTap, req.up, req.hAltM, req.hitDist, req.viewMu,
            true, false, false, req.jet, req.macroState, req.curlMid, false, vec2f(0.5, 0.0), false, -99.0
          );
          let slopeK = select(0.30, 0.25, isFirst);
          let loK = select(-2.3, -2.1, isFirst);
          let hiK = select(1.3, 1.1, isFirst);
          let wTap = smoothstep(sigmaM * loK, sigmaM * hiK, (sTap.muOff - req.muOff) * domeM - dTap * sinElev * slopeK);
          let baseW = select(0.24, 0.36, isFirst);
          let mixW = select(0.38, 0.62, isFirst);
          upstreamTau += sTap.tau * (baseW + (1.0 - baseW) * wTap) * mixW;
          if (isFirst) {
            s1MuOff = sTap.muOff;
            s1Tau = sTap.tau;
          }
        }
        let colTau = mix(req.tau * req.aboveFrac, upstreamTau * (0.25 + 0.75 * req.aboveFrac), 0.58);
        tauSun = mix(tauSun, colTau * airMassL * shadowW, shadowFootFade);
        reliefSlope = clamp((req.muOff - s1MuOff) * 1.35 + (req.tau - s1Tau) * 1.05, -0.75, 0.85) * shadowFootFade;
      }

      // Single-tap directional micro-relief slope along sun direction:
      // Ultra/Ref runs on both CM and CH up to 88m footprint; High focuses on close billowy CM (< 56m)
      // so thin CH veils stay ultra-lean while keeping full 2048^2 + chDetail3D filament crispness.
      let detUser = clamp(shell.morph.y, 0.0, 1.0);
      let footC = (req.hitDist * chShellPitch()) / max(0.08, req.viewMu);
      let microFootHi = select(56.0, 88.0, isUltraOrRef);
      let microAllowed = !isLowTier && !camAbove && (isUltraOrRef || !isIce);
      let microLitW = select(
        (1.0 - smoothstep(22.0, microFootHi, footC)) * detUser * shadowFootFade,
        0.0,
        !microAllowed
      );
      if (microLitW > 0.01 && req.tau > select(0.038, 0.018, isUltraOrRef) && lhLen > 1e-4) {
        let lHDirM = lHoriz / lhLen;
        let dMicro = clamp(footC * 9.5, 55.0, 280.0);
        let lE = dot(lHDirM, lc.localEast.xyz);
        let lS = -dot(lHDirM, lc.localNorth.xyz);
        let uvSunOff = vec2f(lE, lS) * (dMicro * shell.scale.x);
        let hSun = req.hAltM + dMicro * clamp(muL, 0.08, 0.85) * 0.55;
        let detSun = chDetail3D(req.uvFlow + uvSunOff, shell.scale.x, hSun, max(footC, 28.0), req.curlMid, isIce, false, req.viewMu).x;
        let microSlope = clamp((req.det - detSun) * 2.40, -0.80, 0.90) * microLitW;
        reliefSlope = clamp(reliefSlope + microSlope * 0.85, -0.95, 1.08);
        let microOcc = max(0.0, detSun - 0.34) * microLitW * req.tau * select(0.50, 0.28, isIce);
        tauSun += microOcc * airMassL * max(0.35, shadowW);
      }

      let p0Raw = mix(mzHenyeyGreensteinPhase(g1, cosT), mzHenyeyGreensteinPhase(g2, cosT), pBlend);
      let p1Raw = mix(mzHenyeyGreensteinPhase(g1 * msEcc, cosT), mzHenyeyGreensteinPhase(g2 * msEcc, cosT), pBlend);
      let lowSunSoft = smoothstep(-0.04, 0.18, muL);
      let grazingIso = smoothstep(0.03, 0.24, req.viewMu);
      // Soft-shoulder phase knee preserves vivid near-sun silver/gold lining without burning `04_cloud_top`
      // (`cirrostratusFibratus` at 2400 m above low clouds) or `17_ridge` into a flat R=255 fireball.
      let highCamCalm = mix(1.0, 0.36, smoothstep(1400.0, 2350.0, lc.camForward.w));
      let lowSunGlareCalm = mix(0.46, 1.0, smoothstep(0.04, 0.22, muL));
      let pKnee = select(
        mix(2.60, 2.20, lowSunSoft) * mix(0.62, 1.0, grazingIso) * highCamCalm * lowSunGlareCalm,
        mix(0.34, 0.68, lowSunSoft),
        camAbove
      );
      let p0 = (p0Raw * pKnee) / (p0Raw + pKnee);
      let p1 = (p1Raw * pKnee * 0.85) / (p1Raw + pKnee * 0.85);
      let p2 = MZ_INV_4PI;

      var halo = 0.0;
      if (shell.veilCtrl.w > 0.001 && !camAbove) {
        let haloD = (cosT - 0.92718) / 0.024;
        halo = exp(-haloD * haloD) * shell.veilCtrl.w * exp(-req.tau * 1.4) * grazingIso;
      }

      let o0 = exp(-tauSun) * (p0 + halo);
      let o1 = exp(-tauSun * msOcc) * p1 * msContrib;
      let o2 = exp(-tauSun * (msOcc * msOcc)) * p2 * (msContrib * msContrib * 0.62);
      let sideLift = select(
        mix(0.76, 1.24, smoothstep(-0.62, 0.65, reliefSlope * mix(0.35, 1.45, powderVal))),
        mix(0.58, 1.06, smoothstep(-0.62, 0.65, reliefSlope * mix(0.55, 1.45, powderVal))),
        camAbove
      );

      let dayMix = smoothstep(0.06, 0.28, muL);
      let tauRamp = smoothstep(0.04, max(0.08, shell.sunDusk.w), req.tau);
      let rawRelief = mix(shell.sunGain.z, shell.sunGain.w, tauRamp * select(0.35 + 0.65 * req.aboveFrac, 1.0, isIce));
      let belowTone = select(mix(1.0, rawRelief, mix(0.30, 1.0, powderVal)), rawRelief, isIce);
      let hasMidBillow = !isIce && abs(shell.sunGain.z - shell.sunGain.w) > 0.01;
      let aboveTone = select(belowTone, mix(0.76, 1.02, smoothstep(-0.4, 0.6, reliefSlope)), hasMidBillow);
      let backlitAureoleContrast = mix(
        1.0,
        mix(1.14, 0.56, smoothstep(0.08, 1.25, req.tau)),
        smoothstep(0.86, 0.994, cosT) * (1.0 - smoothstep(0.06, 0.24, muL))
      );
      let toneFactor = select(belowTone, aboveTone, camAbove) * backlitAureoleContrast;

      let veilGrazingDamp = mix(shell.veilCtrl.z, 1.0, smoothstep(0.04, 0.30, req.viewMu));
      var baseGain = mix(shell.sunGain.x, shell.sunGain.y, dayMix) * select(veilGrazingDamp, 1.0, camAbove);
      if (camAbove) {
        baseGain *= select(mix(0.42, 0.58, dayMix), mix(0.38, 0.48, dayMix), isIce);
      }
      // Harmonize mid/high cloud illumination with the ground-level twilight/dawn Rayleigh-ozone palette
      // below +2 deg sun so distant mid/high patches peeking through low-cloud gaps never flash cold
      // blue-white against a warm amber-gold dawn/twilight sky (`12_twilight` / `20_sunrise` floating bar).
      let camSunMu = dot(lc.localUp.xyz, lDir);
      let twiLowZone = 1.0 - smoothstep(-0.022, 0.036, camSunMu);
      let twiBelowW = smoothstep(0.006, -0.020, camSunMu);
      let antiSolarDawnW = twiLowZone * smoothstep(-0.05, -0.65, cosT);
      let twiFarCalm = mix(
        1.0,
        1.0 - 0.90 * smoothstep(12000.0, 46000.0, req.hitDist),
        max(twiBelowW, antiSolarDawnW * 0.92)
      );
      let twiGlobalDamp = mix(1.0, mix(0.16, 0.62, smoothstep(-0.045, 0.018, camSunMu)), twiLowZone);
      let twilightScale = chSolarTwilight(hKm, muL) * twiFarCalm * twiGlobalDamp;
      let duskRamp = 1.0 - smoothstep(-0.04, 0.16, muL);
      let duskChroma = clamp(duskRamp * shell.lightGain.w * (0.28 + (1.0 - exp(-tauSun * 0.45)) * 0.14), 0.0, 0.44);
      let warmGold = vec3f(lightT.r * 1.12, lightT.g * 0.94, lightT.b * 0.80);
      let effLightT = mix(lightT, warmGold, duskChroma * (1.0 - dayMix));
      // Blend antisolar +1 deg dawn mid/high shells toward soft Belt-of-Venus lavender-rose instead of brick red (`25_dawn` y=695..790).
      let dawnForwardTint = mix(vec3f(1.16, 0.76, 0.48), vec3f(0.86, 0.76, 0.92), smoothstep(-0.05, -0.65, cosT));
      let warmDawnHarmony = mix(dawnForwardTint, vec3f(0.62, 0.72, 1.05), twiBelowW);
      let styleSunTint = mix(mix(shell.sunDusk.xyz, warmDawnHarmony, twiLowZone * 0.85), shell.sunDay.xyz, dayMix);
      let directScatter = albedo * (o0 * sideLift + o1 * mix(0.85, 1.08, sideLift) + o2) * toneFactor;
      let exposureScale = mix(0.46, 0.38, dayMix);
      var shellDirect = effLightT * sunCol * styleSunTint * directScatter * (baseGain * exposureScale * twilightScale * aboveTrans);
      // Hue-preserving forward-glare soft shoulder keeps stratospheric/upper-tropospheric `cirrostratusFibratus`
      // (`04_cloud_top` at EV100=12.5, `17_ridge`, `20_sunrise`) from clipping R=255 across the solar sky dome
      // while preserving 100% of fibrous `sideLift` / `microSlope` wave contrast!
      let chGlareEnv = smoothstep(0.36, 0.96, cosT) * (1.0 - smoothstep(0.04, 0.30, muL))
                     * mix(0.48, 1.0, smoothstep(1100.0, 2350.0, lc.camForward.w));
      let chGlareKnee = chGlareEnv * 0.00008;
      shellDirect /= (1.0 + max(max(shellDirect.r, shellDirect.g), shellDirect.b) * chGlareKnee);
      radDirect += shellDirect;
    }

    let skyIrrRaw = lcSampleSkyIrradiance(hKm, muL);
    let upperOver = clamp((1.0 - aboveTrans) / 0.70, 0.0, 1.0);
    let skyIrr = mix(skyIrrRaw, vec3f(mzLuma(skyIrrRaw)), upperOver * 0.50) * (1.0 + upperOver * 0.20);
    let daySkyMix = smoothstep(0.06, 0.28, muL);
    let camSunMuAmb = dot(lc.localUp.xyz, lDir);
    let twiAmbLow = 1.0 - smoothstep(-0.022, 0.036, camSunMuAmb);
    let twiAmbBelow = smoothstep(0.008, -0.022, camSunMuAmb);
    let skyTintRaw = mix(shell.skyDusk.xyz, shell.skyDay.xyz, daySkyMix);
    // Warm amber sky harmony at +0.5..+2 deg sunrise (`20_sunrise`), transitioning to authentic
    // cool Blue Hour ozone cobalt below 0 deg (`12_civil_twilight`) so upper mid/high clouds never turn brown.
    let twiTargetTint = mix(vec3f(1.06, 0.74, 0.56), vec3f(0.42, 0.66, 1.24), twiAmbBelow);
    let skyTint = mix(skyTintRaw, twiTargetTint, twiAmbLow * 0.85);
    let selfOcc = exp(-req.tau * req.aboveFrac * shell.sunDay.w);
    let skyVis = select(mix(shell.skyDusk.w, 1.0, selfOcc), mix(0.66, 0.90, selfOcc), camAbove);
    let skyTwScale = mix(0.32, 1.0, smoothstep(-0.04, 0.14, muL))
                   * mix(1.0, 0.32, twiAmbLow)
                   * mix(1.0, 1.0 - 0.78 * smoothstep(12000.0, 48000.0, req.hitDist), twiAmbBelow);
    radAmbient += skyIrr * sunCol * skyTint * MZ_INV_PI * skyVis * shell.moonCtrl.w * skyGain * skyTwScale * 0.46;
    if (gndGain > 0.01) {
      let lowerAlbedo = chLowerAlbedo(req.hAltM);
      let gndEst = lightT * max(0.0, muL) * aboveTrans * 0.62 + skyIrr * 0.68;
      let bounceVis = select(shell.skyDay.w, 0.22, camAbove);
      radAmbient += lowerAlbedo * gndEst * sunCol * (MZ_INV_PI * 0.14 * bounceVis * gndGain * skyTwScale);
    }
  }

  if (lc.moonDirLux.w > 0.0) {
    let mDir = lc.moonDirLux.xyz;
    let muM = dot(req.up, mDir);
    let cosM = dot(dir, mDir);
    let mT = lcSampleTransmittance(hKm, muM);
    let moonCol = lc.moonColor.rgb * lc.moonDirLux.w;
    let aboveMoonT = select(aboveTrans, 1.0, lc.sunDirLux.w > 0.0);
    if (any(mT > vec3f(1e-6))) {
      let rawPhaseM = mix(mzHenyeyGreensteinPhase(g1, cosM), mzHenyeyGreensteinPhase(g2, cosM), pBlend);
      let phaseM = (rawPhaseM * 2.20) / (rawPhaseM + 2.20);
      var moonHalo = 0.0;
      if (shell.veilCtrl.w > 0.001 && !camAbove) {
        let aureole = exp(-max(0.0, 1.0 - cosM) * 42.0) * 0.36;
        let ringD = (cosM - 0.92718) / 0.026;
        let ring22 = exp(-ringD * ringD) * shell.veilCtrl.w * 1.45;
        moonHalo = (aureole + ring22) * exp(-req.tau * 1.3) * smoothstep(0.03, 0.24, req.viewMu);
      }
      let mTau = req.tau * req.aboveFrac / sqrt(muM * muM + 0.03);
      let moonGain = shell.moonCtrl.x * select(1.0, 0.65, camAbove);
      let msM = albedo * (exp(-mTau * 0.80) * (phaseM + moonHalo) + exp(-mTau * 0.28) * MZ_INV_4PI * 0.82 * msGain) * moonGain;
      radDirect += mT * moonCol * vec3f(0.86, 0.95, 1.16) * msM * (0.40 * aboveMoonT);
    }
    let mSky = lcSampleSkyIrradiance(hKm, muM);
    radAmbient += mSky * moonCol * vec3f(0.76, 0.90, 1.24) * MZ_INV_PI * shell.moonCtrl.y * skyGain * 0.40;
  }
  return ChShadeResult(max(vec3f(0.0), radDirect), max(vec3f(0.0), radAmbient));
}

fn chShadeBacklitWave(
  shell: CloudShellDesc,
  up: vec3f,
  dir: vec3f,
  hAltM: f32,
  tauSlant: f32,
  hitDist: f32,
  viewMu: f32,
  aboveTrans: f32
) -> vec3f {
  let hKm = max(0.0, hAltM * 0.001);
  let skyGain = clamp(shell.lightGain.y, 0.2, 2.5);
  let gndGain = clamp(shell.lightGain.z, 0.0, 2.5);
  let powderVal = clamp(shell.morph.w, 0.0, 1.0);
  let g1 = shell.phaseFn.x;
  let g2 = shell.phaseFn.y;
  let pBlend = shell.phaseFn.z;
  let msEcc = shell.ms.z;
  let albedo = shell.ms.w;
  let tRib = exp(-tauSlant);

  var slitL = vec3f(0.0);
  var ribL = vec3f(0.0);
  if (lc.sunDirLux.w > 0.0) {
    let lDir = lc.sunDirLux.xyz;
    let muL = dot(up, lDir);
    let cosT = dot(dir, lDir);
    let lightT = lcSampleTransmittance(hKm, muL);
    let sunCol = lc.sunColor.rgb * lc.sunDirLux.w;
    let dayMix = smoothstep(0.06, 0.28, muL);
    if (any(lightT > vec3f(1e-6))) {
      let lowSunSoft = smoothstep(-0.04, 0.18, muL);
      let pKnee = mix(3.40, 2.20, lowSunSoft);
      let p0Raw = mix(mzHenyeyGreensteinPhase(g1, cosT), mzHenyeyGreensteinPhase(g2, cosT), pBlend);
      let p1Raw = mix(mzHenyeyGreensteinPhase(g1 * msEcc, cosT), mzHenyeyGreensteinPhase(g2 * msEcc, cosT), pBlend);
      let p0 = (p0Raw * pKnee) / (p0Raw + pKnee);
      let p1 = (p1Raw * pKnee * 0.85) / (p1Raw + pKnee * 0.85);
      let twilightScale = chSolarTwilight(hKm, muL);
      let duskChroma = clamp((1.0 - smoothstep(-0.04, 0.16, muL)) * 0.36, 0.0, 0.40);
      let warmGold = vec3f(lightT.r * 1.18, lightT.g * 0.92, lightT.b * 0.74);
      let effLightT = mix(lightT, warmGold, duskChroma * (1.0 - dayMix));
      let slitPhase = MZ_INV_4PI * 0.52 + p0 * 0.28 + p1 * 0.20;
      let slitTint = mix(vec3f(1.16, 0.86, 0.66), vec3f(0.96, 0.99, 1.04), dayMix);
      let waveGain = mix(7.20, 4.30, dayMix) * twilightScale * aboveTrans;
      slitL += effLightT * sunCol * slitTint * slitPhase * waveGain;
      let ribPhase = MZ_INV_4PI * 0.40 + p0 * 0.26 + p1 * 0.34;
      let ribTint = mix(vec3f(0.52, 0.58, 0.86), vec3f(0.62, 0.78, 1.12), dayMix);
      let ribRatio = mix(0.10, 0.018, powderVal);
      ribL += effLightT * sunCol * ribTint * (albedo * ribPhase) * (waveGain * ribRatio);
    }
    let skyIrr = lcSampleSkyIrradiance(hKm, muL);
    let skyTwScale = mix(0.45, 1.0, smoothstep(-0.04, 0.14, muL));
    let slitSkyTint = mix(vec3f(1.06, 0.90, 0.78), vec3f(0.94, 0.98, 1.04), dayMix);
    slitL += skyIrr * sunCol * slitSkyTint * MZ_INV_PI * (0.30 * skyGain * skyTwScale);
    ribL += skyIrr * sunCol * vec3f(0.56, 0.70, 1.12) * MZ_INV_PI * (0.048 * skyGain * skyTwScale);
    if (gndGain > 0.01) {
      let lowerAlbedo = chLowerAlbedo(hAltM);
      let gndEst = lightT * max(0.0, muL) * aboveTrans * 0.62 + skyIrr * 0.68;
      ribL += lowerAlbedo * gndEst * sunCol * (MZ_INV_PI * 0.028 * gndGain * skyTwScale);
    }
  }
  if (lc.moonDirLux.w > 0.0) {
    let mDir = lc.moonDirLux.xyz;
    let muM = dot(up, mDir);
    let cosM = dot(dir, mDir);
    let mT = lcSampleTransmittance(hKm, muM);
    let moonCol = lc.moonColor.rgb * lc.moonDirLux.w;
    let aboveMoonT = select(aboveTrans, 1.0, lc.sunDirLux.w > 0.0);
    if (any(mT > vec3f(1e-6))) {
      let rawPhaseM = mix(mzHenyeyGreensteinPhase(g1, cosM), mzHenyeyGreensteinPhase(g2, cosM), pBlend);
      let phaseM = (rawPhaseM * 2.0) / (rawPhaseM + 2.0);
      let mBase = mT * moonCol * vec3f(0.86, 0.95, 1.16) * (MZ_INV_4PI * 0.45 + phaseM * 0.55) * 2.35 * aboveMoonT;
      slitL += mBase;
      ribL += mBase * vec3f(0.18, 0.25, 0.42);
    }
    let mSky = lcSampleSkyIrradiance(hKm, muM);
    slitL += mSky * moonCol * vec3f(0.82, 0.92, 1.14) * MZ_INV_PI * 0.24 * skyGain;
    ribL += mSky * moonCol * vec3f(0.56, 0.72, 1.14) * MZ_INV_PI * 0.08 * skyGain;
  }
  let directWaveL = mix(ribL, slitL, tRib);
  let grazingSubPx = smoothstep(26000.0, 72000.0, hitDist) * (1.0 - smoothstep(0.06, 0.22, viewMu));
  let horizonMist = max(smoothstep(38000.0, 98000.0, hitDist) * 0.36, grazingSubPx * 0.38);
  return max(vec3f(0.0), mix(directWaveL, mix(ribL, slitL, 0.64), horizonMist));
}

fn chMarchVolumeSegment(
  shell: CloudShellDesc,
  dir: vec3f,
  segEnter: f32,
  segExit: f32,
  fadeEnd: f32,
  isLowTier: bool,
  isUltraOrRef: bool
) -> ChShadeRequest {
  var emptyReq: ChShadeRequest;
  emptyReq.valid = false;
  let shellH = shell.geom.x;
  let halfThick = chBandHalfThickM(shell);
  let h0 = lc.camForward.w;
  let isIce = chHasFlag(shell, CH_FLAG_ICE_PHASE);
  let kernel = i32(shell.geom.w + 0.5);
  let isWaveKernel = kernel == CH_KERNEL_BACKLIT_WAVE;
  let tEnter = max(0.0, segEnter);
  let maxSpan = select(select(36000.0, 24000.0, isWaveKernel), 46000.0, isIce);
  let tExit = min(min(segExit, fadeEnd), tEnter + maxSpan);
  let span = tExit - tEnter;
  if (span <= 1.0) {
    return emptyReq;
  }

  let tMid = 0.5 * (tEnter + tExit);
  let pMid = dir * tMid;
  let midDh = chHeightDelta(pMid);
  let midUp = chUnitUpAt(pMid);
  let midViewMu = abs(dot(midUp, dir));
  let midPoleW = chPolarBlend(midUp);
  let midSurfD = chSurfaceDelta(pMid, midDh);
  let mUvMid = chEffectiveMacroUv(midSurfD, shell, midPoleW);
  let cov = shell.geom.y;
  let highOrbView = h0 > 22000.0;

  // Dual-point macro patch split runs on Ultra/Ref; High/Med/Low use single midpoint patch evaluation
  // (macro periods are >= 185 km, saving ~45% of 9-cell ISSR patch loops with zero visible change).
  let splitFrac = select(
    0.0,
    smoothstep(14000.0, 28000.0, span) * 0.28,
    isUltraOrRef && !highOrbView && kernel != CH_KERNEL_FEATHERED_PLUMES && cov > 0.002
  );
  var macroA: vec4f;
  var macroB: vec4f;
  if (splitFrac > 0.005) {
    let tA = tMid - splitFrac * span;
    let pA = dir * tA;
    let upA = chUnitUpAt(pA);
    let surfA = chSurfaceDelta(pA, chHeightDelta(pA));
    let mUvA = chEffectiveMacroUv(surfA, shell, chPolarBlend(upA));
    macroA = chEvalMacroState(shell, mUvA, cov);
    if (macroA.x < 0.92) {
      let tB = tMid + splitFrac * span;
      let pB = dir * tB;
      let upB = chUnitUpAt(pB);
      let surfB = chSurfaceDelta(pB, chHeightDelta(pB));
      let mUvB = chEffectiveMacroUv(surfB, shell, chPolarBlend(upB));
      let macroBRaw = chEvalMacroState(shell, mUvB, cov);
      macroB = mix(macroBRaw, macroA, smoothstep(0.76, 0.92, macroA.x));
    } else {
      macroB = macroA;
    }
  } else {
    macroA = chEvalMacroState(shell, mUvMid, cov);
    macroB = macroA;
  }
  // Smooth foreshortened low-elevation (< 15 deg) macro patch contrast into a continuous horizon cloud veil
  // so 50..110 km shells never squash into 2-px horizontal zebra stripes (`11_noon`, `26_near`, `28_sunny`, `25_dawn`).
  let grazeMacroCalm = (1.0 - smoothstep(0.065, 0.26, midViewMu)) * (1.0 - 0.70 * smoothstep(2200.0, 9000.0, h0));
  if (grazeMacroCalm > 0.005) {
    let veilMean = cov * 0.42;
    macroA.x = select(0.0, mix(macroA.x, veilMean, grazeMacroCalm * 0.84), macroA.x > 0.002);
    macroB.x = select(0.0, mix(macroB.x, veilMean, grazeMacroCalm * 0.84), macroB.x > 0.002);
  }
  let maxMacroEnv = max(macroA.x, macroB.x);
  if (maxMacroEnv <= 0.002) {
    return emptyReq;
  }

  var synWeights = macroA.yzw;
  if (kernel == CH_KERNEL_SYNOPTIC_MIXED) {
    let wA = select(0.0, macroA.x, macroA.x > 0.002);
    let wB = select(0.0, macroB.x, macroB.x > 0.002);
    let wTot = wA + wB;
    if (wTot > 1e-4) {
      synWeights = (macroA.yzw * wA + macroB.yzw * wB) / wTot;
    } else {
      synWeights = vec3f(0.45, 0.35, 0.20);
    }
  }
  let macroRep = vec4f(maxMacroEnv, synWeights.x, synWeights.y, synWeights.z);
  let jetMid = chEvalJet(shell, mUvMid);

  let shellPxStride = ch.earthGeo.z;
  let lateralW = 1.0 - smoothstep(0.14, 0.48, midViewMu);
  let inBandW = 1.0 - smoothstep(1000.0, 2600.0, abs(h0 - shellH));
  let nearInBandW = inBandW * (1.0 - smoothstep(5000.0, 18000.0, tMid));
  let inBandMuFloor = mix(select(0.032, 0.025, isWaveKernel), 0.22, nearInBandW);
  let insideBand = abs(h0 - shellH) <= halfThick + 180.0;

  // Mass-conserving analytical CDF integration:
  // - Outside the band on High/Med/Low, thin ice clouds (CH) and top-down aerial CM views well
  //   above the shell use 1 exact analytical CDF step (`Cdf(1) - Cdf(0) == 1.0`, zero mass loss).
  // - Ultra uses lean 3/2 outside-band and 4/3 inside-band steps to stay crisp and TDR-safe at 720p.
  let farAboveShell = h0 > shellH + halfThick + 1200.0;
  let ultraSteps = select(select(3u, 2u, isIce), select(4u, 3u, isIce), insideBand);
  let highSteps = select(select(select(2u, 1u, farAboveShell), 1u, isIce), select(4u, 3u, isIce), insideBand);
  let lowSteps = select(select(select(2u, 1u, farAboveShell), 1u, isIce), select(3u, 2u, isIce), !highOrbView && insideBand);
  let stepCount = select(
    select(highSteps, ultraSteps, isUltraOrRef),
    lowSteps,
    isLowTier || highOrbView
  );

  let chordPow = select(1.0, mix(1.0, 1.38, smoothstep(5000.0, 26000.0, span) * lateralW), !highOrbView);
  let smoothStepEst = span / f32(stepCount);
  let allowMicroStep = !highOrbView && !isLowTier;
  let dupFamilyAmp = select(
    select(0.88, 0.56, isWaveKernel),
    select(0.72, 0.58, kernel == CH_KERNEL_FEATHERED_PLUMES),
    isIce
  );

  let jetEast = lc.localEast.xyz * jetMid.z - lc.localNorth.xyz * jetMid.w;
  let jetOrtho = lc.localEast.xyz * jetMid.w + lc.localNorth.xyz * jetMid.z;
  let effPeriod = 1.0 / max(1e-6, shell.scale.x);
  let dupShiftM = effPeriod * select(0.29, 0.34, isIce);
  let dupShiftVec = jetOrtho * dupShiftM + jetEast * (dupShiftM * 0.42);
  let fallShearPerM = select(0.24, 1.42, isIce);

  let uvMid = chMercUv(midSurfD, shell) + jetMid.xy;
  let uvMidP = chPolarUv(midSurfD, shell) + jetMid.xy;
  let uvDetailMid = select(uvMid, uvMidP, midPoleW > 0.5);
  let footMid = (tMid * chShellPitch() * select(1.0, 1.35, isWaveKernel) * shellPxStride) / max(select(0.08, 0.045, isWaveKernel), midViewMu);
  let detUserMid = clamp(shell.morph.y, 0.0, 1.0);
  let detDistFade = 1.0 - smoothstep(105.0, 195.0, footMid);
  var farNoise = 0.50;
  if (maxMacroEnv < 0.995 || detDistFade < 0.999) {
    farNoise = chFarEdgeNoise(mUvMid);
  }
  let needCurl = !isLowTier && !highOrbView && detDistFade > 0.005 && (detUserMid > 0.01 || maxMacroEnv < 0.995);
  var curlMid = vec4f(0.0, 0.0, 0.0, farNoise);
  if (needCurl) {
    curlMid = chSampleCurlMid(uvDetailMid, shell.scale.x, shellH);
  }
  var detMid = vec2f(farNoise, 0.0);
  let allowDetailMid = isUltraOrRef || (footMid < 92.0 && !farAboveShell && !(isIce && h0 > shellH + halfThick));
  if (needCurl) {
    if (detUserMid > 0.01) {
      if (allowDetailMid) {
        let d3 = chDetail3D(uvDetailMid, shell.scale.x, shellH, footMid, curlMid, isIce, isUltraOrRef, midViewMu);
        detMid = vec2f(mix(farNoise, d3.x, detDistFade), d3.y * detDistFade);
      } else {
        detMid = vec2f(mix(farNoise, curlMid.w, detDistFade), 0.0);
      }
    } else if (maxMacroEnv < 0.995) {
      detMid = vec2f(mix(farNoise, curlMid.w, detDistFade), 0.50 * detDistFade);
    }
  }

  var reliefMid = -99.0;
  let rot45 = chHasFlag(shell, CH_FLAG_ROT45);
  let useSilk = kernel == CH_KERNEL_ICE_VEIL && shell.macroCtrl.y > 0.01;
  if (kernel == CH_KERNEL_SYNOPTIC_MIXED || useSilk) {
    let texDimsM = f32(textureDimensions(chShellAtlasArray, 0).x);
    let lodM = chComputeLod(tMid, chEffectiveInvPeriod(shell, midPoleW), max(midViewMu, inBandMuFloor), texDimsM, select(1.00, 1.18, isWaveKernel) * shellPxStride);
    let loTex = chSampleTex(shell.scale.w, chMaybeRot45(uvMid, rot45), chMaybeRot45(uvMidP, rot45), midPoleW, clamp(lodM + 2.1, 2.0, 7.2));
    if (kernel == CH_KERNEL_SYNOPTIC_MIXED) {
      let loMix = loTex.r * synWeights.x + loTex.g * synWeights.y * 1.15 + loTex.b * synWeights.z * 0.65;
      reliefMid = clamp(loMix * 1.60 - 0.44, -1.0, 1.0);
    } else {
      let aLo = clamp((chPickChannel(loTex, shell.vertical.w) - shell.macroCtrl.y) * 1.25, 0.0, 1.0);
      reliefMid = clamp(aLo * 1.55 - 0.55, -1.0, 1.0);
    }
  }

  let longChordT = smoothstep(3200.0, 18000.0, span);
  let horizExtScale = mix(
    1.0,
    select(select(0.28, 0.16, isWaveKernel), 0.22, isIce),
    lateralW * longChordT
  );
  let extBase = select(1.0, shell.veilCtrl.y, isIce) * horizExtScale;
  // Camera-altitude-only C1 fade for secondary duplicatus sub-layer (zero view-angle circular arc seam!).
  let subFade = 1.0 - smoothstep(halfThick + 120.0, halfThick + 900.0, abs(h0 - shellH));
  let allowSubLayer = !highOrbView && !isLowTier && (subFade > 0.005);
  let invSteps = 1.0 / f32(stepCount);

  var trans = 1.0;
  var wDist = 0.0;
  var wAbove = 0.0;
  var wTau = 0.0;
  var wRel = 0.0;
  var wMacro = 0.0;
  var wDet = 0.0;
  var wLitDir = 0.0;
  var wLitAmb = 0.0;
  var wSum = 0.0;
  var colTauAcc = 0.0;
  var hStepPrev = h0 + chHeightDelta(dir * tEnter);
  var tPrev = tEnter;
  let nonLinearChord = abs(chordPow - 1.0) > 1e-4;

  for (var i = 0u; i < stepCount; i++) {
    let t0 = tPrev;
    let u1 = f32(i + 1u) * invSteps;
    let t1 = tEnter + span * select(u1, pow(max(1e-6, u1), chordPow), nonLinearChord);
    tPrev = t1;
    let dt = max(1.0, t1 - t0);
    let t = t0 + 0.5 * dt;
    let p = dir * t;
    let dh = chHeightDelta(p);
    let h = h0 + dh;
    let hStep0 = hStepPrev;
    let hStep1 = h0 + chHeightDelta(dir * t1);
    hStepPrev = hStep1;
    let hLo = min(hStep0, hStep1);
    let hHi = max(hStep0, hStep1);
    let dhSpan = hHi - hLo;
    let up = chUnitUpAt(p);
    let viewMu = abs(dot(up, dir));
    let surfBase = chSurfaceDelta(p, dh);
    let poleW = chPolarBlend(up);
    let mUvStep = chEffectiveMacroUv(surfBase, shell, poleW);
    let effLodDist = max(t, smoothStepEst * 1.45);
    let effLodMu = max(viewMu, inBandMuFloor);

    var macroStep = vec4f(macroA.x, synWeights.x, synWeights.y, synWeights.z);
    if (splitFrac > 0.005) {
      let uChord = clamp((t - tEnter) / span, 0.0, 1.0);
      let mixT = clamp((uChord - (0.5 - splitFrac)) / max(0.01, 2.0 * splitFrac), 0.0, 1.0);
      let envInterp = mix(macroA.x, macroB.x, mixT);
      if (envInterp <= 0.002) {
        continue;
      }
      macroStep.x = envInterp;
    }

    let farUndulKeep = 1.0 - smoothstep(24000.0, 68000.0, t);
    let wA = sin(mUvStep.x * 12.5663706 + mUvStep.y * 6.2831853 + 0.7);
    let wB = cos(mUvStep.x * 6.2831853 - mUvStep.y * 18.8495559 + 2.1);
    let bankAltOff = (wA * 0.60 + wB * 0.40) * select(select(160.0, 95.0, isWaveKernel), 195.0, isIce) * farUndulKeep;
    var dupPresence = 0.0;
    if (allowSubLayer) {
      let dupSig = 0.5 + 0.5 * sin(mUvStep.x * 25.1327412 + mUvStep.y * 18.8495559 - 1.35);
      let dupRaw = mix(0.45, smoothstep(0.16, 0.78, dupSig), farUndulKeep) * dupFamilyAmp * subFade;
      dupPresence = dupRaw * smoothstep(0.002, 0.14, dupRaw);
    }

    let hMain0 = shellH + select(select(-250.0, -120.0, isWaveKernel), 300.0, isIce) + bankAltOff;
    let hSub0 = shellH + select(select(340.0, 225.0, isWaveKernel), -460.0, isIce) - bankAltOff * 0.42;

    let nearMain = select(
      (hHi > hMain0 - 240.0) && (hLo < hMain0 + 510.0),
      (hHi > hMain0 - 680.0) && (hLo < hMain0 + 340.0),
      isIce
    );
    let nearSub = dupPresence > 0.0005 && (hHi > hSub0 - select(select(190.0, 140.0, isWaveKernel), 240.0, isIce)) && (hLo < hSub0 + select(select(295.0, 190.0, isWaveKernel), 260.0, isIce));
    if (!nearMain && !nearSub) {
      continue;
    }

    var stepTau = 0.0;
    var stepRel = 0.0;
    var stepDet = 0.5;
    var stepMacro = macroStep.x;
    var stepLocalZ = 0.5;
    var stepSampleTau = 0.0;

    if (nearMain) {
      let fallM = max(0.0, hMain0 - h);
      let surfMain = surfBase + jetEast * (fallM * fallShearPerM);
      let samp = chEvalDensity(
        shell, surfMain, up, h, effLodDist, effLodMu, isLowTier, isUltraOrRef, allowMicroStep,
        jetMid, macroStep, curlMid, needCurl, detMid, true, reliefMid
      );
      var tauEff = samp.tau;
      if (isWaveKernel) {
        if (macroStep.x < 0.995) {
          tauEff = chApplyPatchEnvelope3D(tauEff, macroStep.x, shell.optics.x * shell.optics.w * 0.65, samp.det);
        }
        tauEff = mix(tauEff, min(tauEff, 1.15), lateralW * longChordT);
      }
      if (tauEff > 0.0004) {
        let thickFill = smoothstep(0.02, 0.54, tauEff);
        var prof = 0.0;
        var localZ = 0.5;
        if (isIce) {
          let botHalf = mix(220.0, 560.0, thickFill);
          let topHalf = mix(105.0, 235.0, thickFill);
          let spanZ = max(100.0, botHalf + topHalf);
          let hBot = hMain0 + samp.muOff * 85.0 - botHalf;
          let duRaw = dhSpan / spanZ;
          if (duRaw > 1e-4) {
            let uLo = clamp((hLo - hBot) / spanZ, 0.0, 1.0);
            let uHi = clamp((hHi - hBot) / spanZ, 0.0, 1.0);
            if (uHi > uLo) {
              prof = (chCdfIce(uHi) - chCdfIce(uLo)) / dhSpan;
              localZ = 0.5 * (uLo + uHi);
            }
          } else {
            let uMid = (h - hBot) / spanZ;
            if (uMid > 0.0 && uMid < 1.0) {
              prof = chPdfIce(uMid) / spanZ;
              localZ = uMid;
            }
          }
        } else {
          let botHalf = mix(select(72.0, 48.0, isWaveKernel), select(145.0, 92.0, isWaveKernel), thickFill);
          let domeAmp = 0.86 + 0.30 * max(0.0, samp.muOff);
          let topHalf = mix(select(110.0, 68.0, isWaveKernel), select(275.0, 150.0, isWaveKernel), thickFill) * domeAmp;
          let spanZ = max(90.0, botHalf + topHalf);
          let hBot = hMain0 + samp.muOff * 60.0 - botHalf;
          let duRaw = dhSpan / spanZ;
          var avgPdf = 0.0;
          if (duRaw > 1e-4) {
            let uLo = clamp((hLo - hBot) / spanZ, 0.0, 1.0);
            let uHi = clamp((hHi - hBot) / spanZ, 0.0, 1.0);
            if (uHi > uLo) {
              avgPdf = (chCdfMid(uHi) - chCdfMid(uLo)) / duRaw;
              localZ = 0.5 * (uLo + uHi);
            }
          } else {
            let uMid = (h - hBot) / spanZ;
            if (uMid > 0.0 && uMid < 1.0) {
              avgPdf = chPdfMid(uMid);
              localZ = uMid;
            }
          }
          if (avgPdf > 1e-6) {
            prof = avgPdf / spanZ;
          }
        }
        if (prof > 1e-7) {
          let mainShare = mix(1.0, 0.76, dupPresence);
          let tM = tauEff * mainShare * prof * dt * extBase;
          stepTau += tM;
          stepSampleTau += tauEff * mainShare;
          stepRel = samp.muOff;
          stepDet = samp.det;
          stepMacro = samp.macroEnv;
          stepLocalZ = localZ;
        }
      }
    }

    if (nearSub) {
      let fallSub = max(0.0, hSub0 - h);
      let surfSub = surfBase + dupShiftVec + jetEast * (fallSub * fallShearPerM * 0.65);
      let sampS = chEvalDensity(
        shell, surfSub, up, h, effLodDist, effLodMu, true, false, false,
        jetMid, macroStep, curlMid, false, vec2f(0.5, 0.0), false, -99.0
      );
      var tauSubEff = sampS.tau;
      if (isWaveKernel) {
        if (macroStep.x < 0.995) {
          tauSubEff = chApplyPatchEnvelope3D(tauSubEff, macroStep.x, shell.optics.x * shell.optics.w * 0.65, 0.5);
        }
        tauSubEff = mix(tauSubEff, min(tauSubEff, 0.95), lateralW * longChordT);
      }
      if (tauSubEff > 0.0005) {
        let thickSub = smoothstep(0.02, 0.50, tauSubEff);
        let botS = mix(select(55.0, 38.0, isWaveKernel), select(112.0, 72.0, isWaveKernel), thickSub) * select(1.0, 1.55, isIce);
        let topS = mix(select(85.0, 56.0, isWaveKernel), select(185.0, 112.0, isWaveKernel), thickSub) * select(1.0, 1.05, isIce);
        let spanS = max(80.0, botS + topS);
        let hBotS = hSub0 + sampS.muOff * 50.0 - botS;
        let duRawS = dhSpan / spanS;
        var avgPdfS = 0.0;
        var localZs = 0.5;
        if (duRawS > 1e-4) {
          let uLoS = clamp((hLo - hBotS) / spanS, 0.0, 1.0);
          let uHiS = clamp((hHi - hBotS) / spanS, 0.0, 1.0);
          if (uHiS > uLoS) {
            avgPdfS = (chCdfSub(uHiS) - chCdfSub(uLoS)) / duRawS;
            localZs = 0.5 * (uLoS + uHiS);
          }
        } else {
          let uMidS = (h - hBotS) / spanS;
          if (uMidS > 0.0 && uMidS < 1.0) {
            avgPdfS = chPdfSub(uMidS);
            localZs = uMidS;
          }
        }
        if (avgPdfS > 1e-6) {
          let profS = avgPdfS / spanS;
          let subShare = select(0.68, 0.52, isIce) * dupPresence;
          let tS = tauSubEff * subShare * profS * dt * extBase;
          if (tS > 1e-6) {
            let subZ = clamp(localZs + select(0.18, -0.14, isIce), 0.0, 1.0);
            let totalT = stepTau + tS;
            let sw = tS / max(1e-6, totalT);
            stepRel = mix(stepRel, sampS.muOff, sw);
            stepLocalZ = mix(stepLocalZ, subZ, sw);
            stepSampleTau += tauSubEff * subShare;
            stepTau = totalT;
          }
        }
      }
    }

    let nearFade = select(1.0, smoothstep(select(90.0, 260.0, isWaveKernel), select(720.0, 1450.0, isWaveKernel), t), insideBand);
    let chordEndFade = 1.0 - smoothstep(maxSpan * 0.68, maxSpan, t - tEnter);
    let bandEdgeFade = mix(1.0, 1.0 - smoothstep(halfThick * 0.74, halfThick, abs(h - shellH)), lateralW);
    stepTau *= nearFade * chordEndFade * bandEdgeFade;
    if (stepTau <= 0.0003) {
      continue;
    }

    let stepT = exp(-stepTau);
    let wt = trans * (1.0 - stepT);
    let relBandH = clamp((h - (shellH - halfThick)) / max(200.0, 2.0 * halfThick), 0.0, 1.0);
    let litHeight = mix(stepLocalZ, relBandH, 0.30);
    let crownLit = clamp(litHeight + stepRel * 0.16, 0.0, 1.0);
    let selfAtten = exp(-colTauAcc * select(0.58, 0.22, isIce));
    let dirScaleStep = mix(select(0.32, 0.72, isIce), select(1.28, 1.14, isIce), smoothstep(0.06, 0.86, crownLit))
                     * mix(select(0.62, 0.80, isIce), 1.0, selfAtten);
    let ambScaleStep = mix(select(0.76, 0.86, isIce), select(1.12, 1.08, isIce), smoothstep(0.08, 0.85, crownLit));
    let aboveStep = clamp(1.0 - litHeight, 0.06, 0.94);

    wDist += wt * t;
    wAbove += wt * aboveStep;
    wTau += wt * stepSampleTau;
    wRel += wt * stepRel;
    wMacro += wt * stepMacro;
    wDet += wt * stepDet;
    wLitDir += wt * dirScaleStep;
    wLitAmb += wt * ambScaleStep;
    wSum += wt;
    colTauAcc += stepTau;
    trans *= stepT;
    if (trans < 0.015) {
      break;
    }
  }

  if (wSum <= 1e-5) {
    return emptyReq;
  }
  let invW = 1.0 / wSum;
  let repDist = wDist * invW;
  let fadeR = chFarFadeRange(h0, shellH);
  let linFade = 1.0 - smoothstep(fadeR.x, fadeR.y, repDist);
  var alpha = (1.0 - trans) * linFade * sqrt(linFade);
  if (isIce) {
    alpha *= smoothstep(0.0, 0.008, alpha);
    if (alpha <= 0.000005) {
      return emptyReq;
    }
  } else if (alpha <= 0.001) {
    return emptyReq;
  }

  let repP = dir * repDist;
  let repDh = chHeightDelta(repP);
  let repUp = chUnitUpAt(repP);
  let repViewMu = abs(dot(repUp, dir));
  let grazeAlphaTaper = mix(smoothstep(0.032, 0.165, repViewMu), 1.0, smoothstep(2200.0, 9000.0, h0) * 0.78);
  alpha *= grazeAlphaTaper;
  if (alpha <= select(0.001, 0.000005, isIce)) {
    return emptyReq;
  }
  let repSurfD = chSurfaceDelta(repP, repDh);
  let repUv = select(chMercUv(repSurfD, shell), chPolarUv(repSurfD, shell), chPolarBlend(repUp) > 0.5) + jetMid.xy;
  let litReliefW = smoothstep(0.06, 0.72, lateralW);
  let outLitDir = mix(1.0, wLitDir * invW, litReliefW);
  let outLitAmb = mix(1.0, wLitAmb * invW, litReliefW);
  return ChShadeRequest(
    true, repSurfD, repUp, repDist, h0 + repDh, repViewMu,
    wTau * invW, wRel * invW, wMacro * invW, wAbove * invW, wDet * invW, repUv, curlMid, alpha,
    macroRep, jetMid, outLitDir, outLitAmb
  );
}

fn chEvalBandSegment(
  shell: CloudShellDesc,
  uv: vec2f,
  dir: vec3f,
  segEnter: f32,
  segExit: f32,
  isLowTier: bool,
  isUltraOrRef: bool,
  camAbove: bool
) -> ChShellHit {
  let empty = ChShellHit(vec3f(0.0), 0.0, -1.0);
  let shellH = shell.geom.x;
  let fadeR = chFarFadeRange(lc.camForward.w, shellH);
  if (segExit <= segEnter || segEnter >= fadeR.y) {
    gFgBandScatter = 0.0;
    return empty;
  }
  gFgBandScatter = select(0.0, gFgLowScatter, gFgLowDist > 0.0 && segEnter > gFgLowDist);
  let isIce = chHasFlag(shell, CH_FLAG_ICE_PHASE);
  let kernel = i32(shell.geom.w + 0.5);

  var backlitHit = empty;
  var backlitW = 0.0;
  if (kernel == CH_KERNEL_BACKLIT_WAVE && !camAbove) {
    let midT = 0.5 * (segEnter + min(segExit, fadeR.y));
    let pMid = dir * midT;
    let muMid = abs(dot(chUnitUpAt(pMid), dir));
    let insideWave = abs(lc.camForward.w - shellH) <= chBandHalfThickM(shell) + 180.0;
    backlitW = select(smoothstep(0.14, 0.30, muMid), 0.0, insideWave);
    if (backlitW > 0.005) {
      let rootsC = lcSphereRoots(dir, shellH);
      let hitDist = rootsC.y;
      if (hitDist > 0.0 && hitDist < fadeR.y) {
        let linFade = 1.0 - smoothstep(fadeR.x, fadeR.y, hitDist);
        let horizFade = linFade * sqrt(linFade);
        if (horizFade > 0.002) {
          let p = dir * hitDist;
          let up = chUnitUpAt(p);
          let viewMu = abs(dot(up, dir));
          let surfD = chSurfaceDelta(p, shellH - lc.camForward.w);
          let poleW = chPolarBlend(up);
          let uvRef = select(chMercUv(surfD, shell), chPolarUv(surfD, shell), poleW > 0.5);
          let mUvS = chEffectiveMacroUv(surfD, shell, poleW);
          let macroS = chEvalMacroState(shell, mUvS, shell.geom.y);
          if (macroS.x > 0.002) {
            let jetS = chEvalJet(shell, mUvS);
            var curlS = vec4f(0.0, 0.0, 0.0, 0.5);
            if (!isLowTier) {
              curlS = chSampleCurlMid(uvRef + jetS.xy, shell.scale.x, shellH);
            }
            let uSamp = chEvalDensity(
              shell, surfD, up, shellH, hitDist, viewMu, isLowTier, isUltraOrRef, true,
              jetS, macroS, curlS, !isLowTier, vec2f(0.5, 0.0), false, -99.0
            );
            if (uSamp.tau > 0.0005) {
              let env = clamp(uSamp.macroEnv, 0.0, 1.0);
              let ribNorm = clamp(uSamp.tau / max(0.12, shell.optics.x * shell.optics.w * 0.38), 0.0, 1.0);
              let edgeZone = pow(max(1e-6, env), 0.72) * (1.0 - env) * 3.45;
              let softPatch = smoothstep(0.05, 0.94, clamp(env + (uSamp.det - 0.48) * 0.56 * edgeZone + (ribNorm - 0.36) * 0.44 * edgeZone, 0.0, 1.0));
              let tauFadeHi = mix(0.085, 0.018, smoothstep(0.60, 1.0, env));
              let waveGrazeFade = mix(smoothstep(0.032, 0.165, viewMu), 1.0, smoothstep(2200.0, 9000.0, lc.camForward.w) * 0.78);
              let sheetAlpha = select(0.0, pow(max(1e-6, softPatch), 1.32), softPatch > 0.0) * smoothstep(0.0, tauFadeHi, uSamp.tau) * horizFade * waveGrazeFade;
              if (sheetAlpha > 0.001) {
                let rimSoften = 1.0 - smoothstep(0.18, 0.86, softPatch);
                let tauWave = uSamp.tau * mix(1.0, 0.48, rimSoften) * min(1.0 / sqrt(viewMu * viewMu + 0.014), 4.6) * 2.30;
                var aboveT = 1.0;
                if (!isLowTier && ch.shellFlags.y > 1.5) {
                  let lDir = select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0);
                  aboveT = chUpperIceTransmittance(p, shellH, up, lDir);
                }
                let waveL = chShadeBacklitWave(shell, up, dir, shellH, tauWave, hitDist, viewMu, aboveT);
                let camSunMuW = select(1.0, dot(lc.localUp.xyz, lc.sunDirLux.xyz), lc.sunDirLux.w > 0.0);
                let waveTwCalm = 1.0 - 0.94 * smoothstep(22000.0, 62000.0, hitDist) * (1.0 - smoothstep(-0.036, 0.024, camSunMuW));
                backlitHit = ChShellHit(chApplyAerial(uv, dir, hitDist, waveL * waveTwCalm * sheetAlpha, sheetAlpha), sheetAlpha, hitDist);
              }
            }
          }
        }
      }
      if (backlitW >= 0.995) {
        return backlitHit;
      }
    }
  }

  let req = chMarchVolumeSegment(shell, dir, segEnter, segExit, fadeR.y, isLowTier, isUltraOrRef);
  var volHit = empty;
  if (req.valid) {
    var aboveT = 1.0;
    if (!isIce && !isLowTier && ch.shellFlags.y > 1.5 && (isUltraOrRef || (!camAbove && req.hitDist < 36000.0))) {
      let lDir = select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0);
      aboveT = chUpperIceTransmittance(dir * req.hitDist, req.hAltM, req.up, lDir);
    }
    let sp = chShadeSplit(shell, req, dir, isLowTier, isUltraOrRef, camAbove, aboveT);
    // Attenuate >34..82 km high-shell direct/sky glare when observer sun is below/at horizon (`12_twilight`
    // [1004,814] & `20_sunrise` [57,809]) so distant high shells seen through low-cloud gaps match twilight haze.
    let camSunMuSh = select(1.0, dot(lc.localUp.xyz, lc.sunDirLux.xyz), lc.sunDirLux.w > 0.0);
    let obsHorizonTwCalm = 1.0 - 0.94 * smoothstep(22000.0, 62000.0, req.hitDist) * (1.0 - smoothstep(-0.036, 0.024, camSunMuSh));
    let scatterL = max(vec3f(0.0), (sp.direct * req.litDirScale + sp.ambient * req.litAmbScale) * obsHorizonTwCalm);
    volHit = ChShellHit(chApplyAerial(uv, dir, req.hitDist, scatterL * req.alpha, req.alpha), req.alpha, req.hitDist);
  }
  if (backlitW > 0.005) {
    let blendDist = select(volHit.dist, backlitHit.dist, backlitHit.dist > 0.0 && (volHit.dist < 0.0 || backlitW > 0.5));
    return ChShellHit(mix(volHit.rad, backlitHit.rad, backlitW), mix(volHit.alpha, backlitHit.alpha, backlitW), blendDist);
  }
  return volHit;
}

fn chEvalShell(
  shell: CloudShellDesc,
  uv: vec2f,
  dir: vec3f,
  hitsGround: bool,
  groundT: f32,
  lowFullyOpaque: bool,
  isLowTier: bool,
  isUltraOrRef: bool
) -> ChShellPair {
  let empty = ChShellHit(vec3f(0.0), 0.0, -1.0);
  if (!chIsActive(shell)) {
    return ChShellPair(empty, empty);
  }
  let shellH = shell.geom.x;
  let halfThick = chBandHalfThickM(shell);
  let botH = max(400.0, shellH - halfThick);
  let topH = shellH + halfThick;
  let camH = lc.camForward.w;
  let maxDist = select(2000000.0, groundT, hitsGround);
  if (lowFullyOpaque && camH < botH) {
    return ChShellPair(empty, empty);
  }

  let botR = lcSphereRoots(dir, botH);
  let topR = lcSphereRoots(dir, topH);
  var seg0 = vec2f(-1.0, -1.0);
  var seg1 = vec2f(-1.0, -1.0);
  var above0 = false;
  var above1 = false;
  var segCount = 0u;

  if (camH < botH) {
    if (botR.y > 0.0 && topR.y > botR.y && botR.y < maxDist) {
      seg0 = vec2f(botR.y, min(topR.y, maxDist));
      above0 = false;
      segCount = 1u;
    }
  } else if (camH <= topH) {
    let hitsBot = botR.x > 0.0;
    let firstExit = select(topR.y, botR.x, hitsBot);
    if (firstExit > 1.0) {
      seg0 = vec2f(0.0, min(firstExit, maxDist));
      above0 = camH > shellH;
      segCount = 1u;
    }
    if (hitsBot && !hitsGround && !lowFullyOpaque && botR.y > botR.x + 120.0 && topR.y > botR.y && botR.y < maxDist) {
      seg1 = vec2f(botR.y, min(topR.y, maxDist));
      above1 = false;
      segCount = 2u;
    }
  } else {
    if (topR.x > 0.0 && topR.x < maxDist) {
      let hitsBot = botR.x > topR.x;
      let firstExit = select(topR.y, botR.x, hitsBot);
      if (firstExit > topR.x + 1.0) {
        seg0 = vec2f(topR.x, min(firstExit, maxDist));
        above0 = true;
        segCount = 1u;
      }
      if (isUltraOrRef && hitsBot && !hitsGround && !lowFullyOpaque && camH <= 22000.0 && botR.y > botR.x + 120.0 && topR.y > botR.y && botR.y < maxDist) {
        seg1 = vec2f(botR.y, min(topR.y, maxDist));
        above1 = false;
        segCount = 2u;
      }
    }
  }

  var out0 = empty;
  var out1 = empty;
  if (segCount >= 1u) {
    out0 = chEvalBandSegment(shell, uv, dir, seg0.x, seg0.y, isLowTier, isUltraOrRef, above0);
  }
  if (segCount >= 2u && out0.alpha < 0.96) {
    out1 = chEvalBandSegment(shell, uv, dir, seg1.x, seg1.y, isLowTier, isUltraOrRef, above1);
  }
  return ChShellPair(out0, out1);
}

fn chSurfaceDistFromRaw(pxCenter: vec2f, rawDepth: f32, depthViewport: vec2f) -> f32 {
  let covered = rawDepth > 0.0;
  let surface = MZ_reconstructSceneDepth(
    pxCenter,
    rawDepth,
    vec4f(0.0, 0.0, depthViewport),
    lcScene.rasterInverseProjection,
    covered
  );
  if (!surface.valid) {
    return 1e30;
  }
  if (lcScene.jitterFlags.z > 0.5) {
    return max(0.0, -surface.positionEC.z);
  }
  return length(surface.positionEC);
}

fn chSanitizeCloud(v: vec4f) -> vec4f {
  let finR = (bitcast<vec3u>(v.rgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let finA = (bitcast<u32>(v.a) & 0x7f800000u) != 0x7f800000u;
  if (!all(finR) || !finA) {
    return vec4f(0.0);
  }
  return vec4f(clamp(v.rgb, vec3f(0.0), vec3f(50000.0)), clamp(v.a, 0.0, 1.0));
}

// Porter-Duff premultiplied `front` over `bg` in shared stored radiance domain.
fn chBlendPremulOver(front: vec4f, bg: vec4f) -> vec4f {
  let invA = clamp(1.0 - front.a, 0.0, 1.0);
  return vec4f(front.rgb + bg.rgb * invA, clamp(front.a + bg.a * invA, 0.0, 1.0));
}

struct ChLowSample {
  color: vec4f,
  dist: f32,
  compInfo: vec4f,
  minAlpha: f32,
  allComplete: bool,
  anyComplete: bool,
};

fn chEncodeCutDist(distM: f32) -> f32 {
  return clamp(log2(max(0.0, distM) + 1.0) / 18.0, 0.0, 1.0);
}

fn chTapLum(c: vec4f) -> f32 {
  return dot(max(c.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
}

fn chSealLowPinholeFromNeighbors(tap: vec4f, cL: vec4f, cR: vec4f, cU: vec4f, cD: vec4f) -> vec4f {
  let minH = min(cL.a, cR.a);
  let minV = min(cU.a, cD.a);
  var res = tap;
  if (tap.a < 0.985) {
    let hW = smoothstep(0.022, 0.095, minH - tap.a) * smoothstep(0.32, 0.58, minH);
    let vW = smoothstep(0.022, 0.095, minV - tap.a) * smoothstep(0.32, 0.58, minV);
    let sumW = hW + vW;
    if (sumW > 0.001) {
      let meanC = ((cL + cR) * (0.5 * hW) + (cU + cD) * (0.5 * vW)) / sumW;
      let sealW = clamp(max(hW, vW) * 0.95 + min(hW, vW) * 0.05, 0.0, 0.98) * (1.0 - smoothstep(0.92, 0.985, tap.a));
      res = mix(res, meanC, sealW);
    }
  }
  let minAllA = min(minH, minV);
  if (minAllA >= 0.38 && res.a >= 0.36) {
    let lRes = chTapLum(res);
    let lL = chTapLum(cL);
    let lR = chTapLum(cR);
    let lU = chTapLum(cU);
    let lD = chTapLum(cD);
    let hi0 = max(lL, lR);
    let lo0 = min(lL, lR);
    let hi1 = max(lU, lD);
    let lo1 = min(lU, lD);
    // Use 2nd-largest cardinal luminance (`secondCardL`) so 2x1 adjacent bright pinhole pairs cannot shield each other.
    let secondCardL = max(min(hi0, hi1), max(lo0, lo1));
    if (lRes > secondCardL * 1.28 + 1e-5) {
      let meanCard = (cL + cR + cU + cD) * 0.25;
      let ffW = smoothstep(0.52, 0.78, minAllA) * smoothstep(secondCardL * 1.28, secondCardL * 1.78 + 1e-4, lRes);
      res = mix(res, meanCard, ffW * 0.96);
    }
  }
  return res;
}

fn chMitchellWeights(t: f32) -> vec4f {
  // Mitchell-Netravali (B = 1/3, C = 1/3) cubic filter: minimizes subpixel phase-shift shimmer
  // when upsampling low-cloud radiance (`960x540 -> 2560x1440`) onto the native 1:1 shell grid.
  let t2 = t * t;
  let t3 = t2 * t;
  return vec4f(
    -7.0 * t3 + 15.0 * t2 - 9.0 * t + 1.0,
    21.0 * t3 - 36.0 * t2 + 16.0,
    -21.0 * t3 + 27.0 * t2 + 9.0 * t + 1.0,
    7.0 * t3 - 6.0 * t2
  ) * (1.0 / 18.0);
}

fn chLoadLowCompleteOrFallback(q: vec2i, fallback: vec4f, lowHi: vec2i) -> vec4f {
  let c = clamp(q, vec2i(0), lowHi);
  let ok = textureLoad(chLowCompleteTex, c, 0).r > 0.5;
  return select(fallback, chSanitizeCloud(textureLoad(chLowColorTex, c, 0)), ok);
}

// Completeness-aware, valid-depth-weighted low-cloud resample from internal grid (`960x540` / `768x432`)
// onto native 1:1 shell grid (`2560x1440`). Never blends `-1.0` sky sentinels into valid cloud depth!
fn chSampleLowCloud(
  uv: vec2f,
  lowSize: vec2f,
  sameDims: bool,
  px: vec2i,
  lowClippedByGround: bool,
  opaqueDistM: f32
) -> ChLowSample {
  if (sameDims) {
    let c = textureLoad(chLowColorTex, px, 0);
    let d = textureLoad(chLowDistTex, px, 0).r;
    let m = textureLoad(chLowCompleteTex, px, 0);
    let ok = m.r > 0.5;
    return ChLowSample(c, d, m, c.a, ok, ok);
  }
  let lowHi = vec2i(lowSize) - vec2i(1);
  let p = uv * lowSize - vec2f(0.5);
  let base = vec2i(floor(p));
  let f = fract(p);

  let q00 = clamp(base, vec2i(0), lowHi);
  let q10 = clamp(base + vec2i(1, 0), vec2i(0), lowHi);
  let q01 = clamp(base + vec2i(0, 1), vec2i(0), lowHi);
  let q11 = clamp(base + vec2i(1, 1), vec2i(0), lowHi);

  let m00 = textureLoad(chLowCompleteTex, q00, 0);
  let m10 = textureLoad(chLowCompleteTex, q10, 0);
  let m01 = textureLoad(chLowCompleteTex, q01, 0);
  let m11 = textureLoad(chLowCompleteTex, q11, 0);
  let ok00 = m00.r > 0.5;
  let ok10 = m10.r > 0.5;
  let ok01 = m01.r > 0.5;
  let ok11 = m11.r > 0.5;
  let allComplete = ok00 && ok10 && ok01 && ok11;
  // ONLY when opaque geometry actually clips the low-cloud deck (`lowClippedByGround`, e.g.,
  // mountain crests in front of clouds — NOT Earth's ocean floating behind an aerial cloud sea),
  // prefer clipped low-cloud taps (`!ok`) so unclipped sky clouds never bleed across mountain crests.
  let want00 = select(!ok00, ok00, !lowClippedByGround);
  let want10 = select(!ok10, ok10, !lowClippedByGround);
  let want01 = select(!ok01, ok01, !lowClippedByGround);
  let want11 = select(!ok11, ok11, !lowClippedByGround);
  let allWanted = want00 && want10 && want01 && want11;
  let anyWanted = want00 || want10 || want01 || want11;

  var c00 = textureLoad(chLowColorTex, q00, 0);
  var c10 = textureLoad(chLowColorTex, q10, 0);
  var c01 = textureLoad(chLowColorTex, q01, 0);
  var c11 = textureLoad(chLowColorTex, q11, 0);
  let rawMaxA = max(max(c00.a, c10.a), max(c01.a, c11.a));
  let rawMaxRgb = max(max(c00.rgb, c10.rgb), max(c01.rgb, c11.rgb));
  // Fast clear-sky return (>65% of sunny/sunset screen): skips all 4 r32float dist loads & cubic weights.
  if (allComplete && !lowClippedByGround && rawMaxA <= 0.0 && all(rawMaxRgb <= vec3f(0.0))) {
    return ChLowSample(vec4f(0.0), -1.0, vec4f(1.0, 0.0, 0.0, 1.0), 0.0, true, true);
  }
  let rawMinA = min(min(c00.a, c10.a), min(c01.a, c11.a));
  let l00 = chTapLum(c00);
  let l10 = chTapLum(c10);
  let l01 = chTapLum(c01);
  let l11 = chTapLum(c11);
  let rawMinL = min(min(l00, l10), min(l01, l11));
  let rawMaxL = max(max(l00, l10), max(l01, l11));
  let hasPinholeOrCrumb =
    (rawMinA < 0.98 && rawMaxA > 0.42 && (rawMaxA - rawMinA) > 0.030) ||
    (rawMinA > 0.36 && rawMaxL > rawMinL * 1.24 + 1e-5);
  if (allComplete && !lowClippedByGround && hasPinholeOrCrumb) {
    let raw00 = c00;
    let raw10 = c10;
    let raw01 = c01;
    let raw11 = c11;
    let cL0 = textureLoad(chLowColorTex, vec2i(max(0, q00.x - 1), q00.y), 0);
    let cR0 = textureLoad(chLowColorTex, vec2i(min(lowHi.x, q10.x + 1), q10.y), 0);
    let cU0 = textureLoad(chLowColorTex, vec2i(q00.x, max(0, q00.y - 1)), 0);
    let cU1 = textureLoad(chLowColorTex, vec2i(q10.x, max(0, q10.y - 1)), 0);
    let cL1 = textureLoad(chLowColorTex, vec2i(max(0, q01.x - 1), q01.y), 0);
    let cR1 = textureLoad(chLowColorTex, vec2i(min(lowHi.x, q11.x + 1), q11.y), 0);
    let cD0 = textureLoad(chLowColorTex, vec2i(q01.x, min(lowHi.y, q01.y + 1)), 0);
    let cD1 = textureLoad(chLowColorTex, vec2i(q11.x, min(lowHi.y, q11.y + 1)), 0);
    let s10For00 = select(raw10, cR0, q00.x == q10.x);
    let s01For00 = select(raw01, cD0, q00.y == q01.y);
    let s00For10 = select(raw00, cL0, q10.x == q00.x);
    let s11For10 = select(raw11, cD1, q10.y == q11.y);
    let s11For01 = select(raw11, cR1, q01.x == q11.x);
    let s00For01 = select(raw00, cU0, q01.y == q00.y);
    let s01For11 = select(raw01, cL1, q11.x == q01.x);
    let s10For11 = select(raw10, cU1, q11.y == q10.y);
    c00 = chSealLowPinholeFromNeighbors(raw00, cL0, s10For00, cU0, s01For00);
    c10 = chSealLowPinholeFromNeighbors(raw10, s00For10, cR0, cU1, s11For10);
    c01 = chSealLowPinholeFromNeighbors(raw01, cL1, s11For01, s00For01, cD0);
    c11 = chSealLowPinholeFromNeighbors(raw11, s01For11, cR1, s10For11, cD1);
    // Zero-extra-fetch 2x1 / 2x2 quad pinhole sealer using 2nd-order outer perimeter statistics (`minOuterA >= 0.38`).
    let minOuterA = min(min(min(cL0.a, cR0.a), min(cU0.a, cU1.a)), min(min(cL1.a, cR1.a), min(cD0.a, cD1.a)));
    if (minOuterA >= 0.38) {
      let meanOuter = (cL0 + cR0 + cU0 + cU1 + cL1 + cR1 + cD0 + cD1) * 0.125;
      let oA = max(max(chTapLum(cL0), chTapLum(cR0)), max(chTapLum(cU0), chTapLum(cU1)));
      let oB = max(max(chTapLum(cL1), chTapLum(cR1)), max(chTapLum(cD0), chTapLum(cD1)));
      let oA2 = min(max(chTapLum(cL0), chTapLum(cR0)), max(chTapLum(cU0), chTapLum(cU1)));
      let oB2 = min(max(chTapLum(cL1), chTapLum(cR1)), max(chTapLum(cD0), chTapLum(cD1)));
      let secondOuterL = max(min(oA, oB), max(oA2, oB2));
      let outW = smoothstep(0.38, 0.72, minOuterA);
      c00 = mix(c00, meanOuter, outW * max(smoothstep(0.04, 0.16, minOuterA - c00.a), smoothstep(secondOuterL * 1.25, secondOuterL * 1.72 + 1e-4, chTapLum(c00))) * 0.96);
      c10 = mix(c10, meanOuter, outW * max(smoothstep(0.04, 0.16, minOuterA - c10.a), smoothstep(secondOuterL * 1.25, secondOuterL * 1.72 + 1e-4, chTapLum(c10))) * 0.96);
      c01 = mix(c01, meanOuter, outW * max(smoothstep(0.04, 0.16, minOuterA - c01.a), smoothstep(secondOuterL * 1.25, secondOuterL * 1.72 + 1e-4, chTapLum(c01))) * 0.96);
      c11 = mix(c11, meanOuter, outW * max(smoothstep(0.04, 0.16, minOuterA - c11.a), smoothstep(secondOuterL * 1.25, secondOuterL * 1.72 + 1e-4, chTapLum(c11))) * 0.96);
    }
  }
  let minAlpha = min(min(c00.a, c10.a), min(c01.a, c11.a));

  let filterTaps = anyWanted && !allWanted;
  let bw00 = (1.0 - f.x) * (1.0 - f.y);
  let bw10 = f.x * (1.0 - f.y);
  let bw01 = (1.0 - f.x) * f.y;
  let bw11 = f.x * f.y;

  var cw00 = select(bw00, bw00 * select(1e-5, 1.0, want00), filterTaps);
  var cw10 = select(bw10, bw10 * select(1e-5, 1.0, want10), filterTaps);
  var cw01 = select(bw01, bw01 * select(1e-5, 1.0, want01), filterTaps);
  var cw11 = select(bw11, bw11 * select(1e-5, 1.0, want11), filterTaps);

  var d00 = -1.0;
  var d10 = -1.0;
  var d01 = -1.0;
  var d11 = -1.0;
  var distLoaded = false;

  // If a ground-clipped cell has zero clipped low-cloud neighbors (e.g. 1-2 px mountain crest border
  // or grazing ocean-horizon transition), keep ONLY clouds strictly in front of the opaque surface
  // (`0 < d < opaqueDistM`) and suppress background clouds sitting behind the mountain cleanly.
  var suppressAll = false;
  if (lowClippedByGround && !anyWanted) {
    d00 = textureLoad(chLowDistTex, q00, 0).r;
    d10 = textureLoad(chLowDistTex, q10, 0).r;
    d01 = textureLoad(chLowDistTex, q01, 0).r;
    d11 = textureLoad(chLowDistTex, q11, 0).r;
    distLoaded = true;
    let fg00 = d00 > 0.0 && d00 < opaqueDistM;
    let fg10 = d10 > 0.0 && d10 < opaqueDistM;
    let fg01 = d01 > 0.0 && d01 < opaqueDistM;
    let fg11 = d11 > 0.0 && d11 < opaqueDistM;
    if (!(fg00 || fg10 || fg01 || fg11)) {
      suppressAll = true;
    } else {
      cw00 = select(1e-5, bw00, fg00);
      cw10 = select(1e-5, bw10, fg10);
      cw01 = select(1e-5, bw01, fg01);
      cw11 = select(1e-5, bw11, fg11);
    }
  }
  let cwSum = max(1e-7, cw00 + cw10 + cw01 + cw11);
  let bilinColor = (c00 * cw00 + c10 * cw10 + c01 * cw01 + c11 * cw11) / cwSum;
  var color = select(bilinColor, vec4f(0.0), suppressAll);
  if (allComplete && !lowClippedByGround && !suppressAll && !hasPinholeOrCrumb) {
    let loC = min(min(c00, c10), min(c01, c11));
    let hiC = max(max(c00, c10), max(c01, c11));
    let diffC = hiC.rgb - loC.rgb;
    if (hiC.a > 0.0001 && ((hiC.a - loC.a) >= 0.0015 || dot(diffC, diffC) >= 0.0003 * (dot(hiC.rgb, hiC.rgb) + 1e-5))) {
      let wx = chMitchellWeights(f.x);
      let wy = chMitchellWeights(f.y);
      var acc = (c00 * wx.y + c10 * wx.z) * wy.y + (c01 * wx.y + c11 * wx.z) * wy.z;
      acc += chLoadLowCompleteOrFallback(base + vec2i(0, -1), bilinColor, lowHi) * (wx.y * wy.x);
      acc += chLoadLowCompleteOrFallback(base + vec2i(1, -1), bilinColor, lowHi) * (wx.z * wy.x);
      acc += chLoadLowCompleteOrFallback(base + vec2i(-1, 0), bilinColor, lowHi) * (wx.x * wy.y);
      acc += chLoadLowCompleteOrFallback(base + vec2i(2, 0), bilinColor, lowHi) * (wx.w * wy.y);
      acc += chLoadLowCompleteOrFallback(base + vec2i(-1, 1), bilinColor, lowHi) * (wx.x * wy.z);
      acc += chLoadLowCompleteOrFallback(base + vec2i(2, 1), bilinColor, lowHi) * (wx.w * wy.z);
      acc += chLoadLowCompleteOrFallback(base + vec2i(0, 2), bilinColor, lowHi) * (wx.y * wy.w);
      acc += chLoadLowCompleteOrFallback(base + vec2i(1, 2), bilinColor, lowHi) * (wx.z * wy.w);
      let w12 = max(1e-5, 1.0 - (wx.x + wx.w) * (wy.x + wy.w));
      let cubicC = acc / w12;
      // Clamp-bounded subpixel-centered edge contrast recovery sharpens 1056x594 -> 2560x1440 cumulus rims with zero texel-grid step or ringing.
      let sharpC = cubicC + (cubicC - bilinColor) * 0.14;
      color = clamp(sharpC, max(vec4f(0.0), loC), vec4f(hiC.rgb, min(1.0, hiC.a)));
    }
  }

  var dist = -1.0;
  if (color.a > 0.0001 || any(color.rgb > vec3f(1e-6))) {
    if (!distLoaded) {
      d00 = textureLoad(chLowDistTex, q00, 0).r;
      d10 = textureLoad(chLowDistTex, q10, 0).r;
      d01 = textureLoad(chLowDistTex, q01, 0).r;
      d11 = textureLoad(chLowDistTex, q11, 0).r;
    }
    let dw00 = select(0.0, cw00 * c00.a, d00 > 0.0 && c00.a > 0.0005);
    let dw10 = select(0.0, cw10 * c10.a, d10 > 0.0 && c10.a > 0.0005);
    let dw01 = select(0.0, cw01 * c01.a, d01 > 0.0 && c01.a > 0.0005);
    let dw11 = select(0.0, cw11 * c11.a, d11 > 0.0 && c11.a > 0.0005);
    let dwSum = dw00 + dw10 + dw01 + dw11;
    if (dwSum > 1e-6) {
      dist = (d00 * dw00 + d10 * dw10 + d01 * dw01 + d11 * dw11) / dwSum;
    }
  }

  let avgCut = (m00.g * bw00 + m10.g * bw10 + m01.g * bw01 + m11.g * bw11);
  let anyComplete = ok00 || ok10 || ok01 || ok11;
  let compInfo = vec4f(select(0.0, 1.0, anyComplete), select(avgCut, 0.0, anyComplete), 0.0, 1.0);
  return ChLowSample(color, dist, compInfo, minAlpha, allComplete, anyComplete);
}

// Physical cloud-mediated solar disc diffusion & ice-crystal corona:
// Eliminates the razor-sharp 10^8 cd/m^2 sticker disc punching through translucent cirrus/altocumulus
// via exact sky-compensated disc closure + optical-depth-governed forward glare, while leaving clear
// sky (a0 <= 0.04) and terrain-occluded pixels completely untouched.
fn chDiffuseSolarDisc(
  composed: vec4f,
  dir: vec3f,
  uv: vec2f,
  invStorageScale: f32,
  unoccludedSky: bool
) -> vec4f {
  if (!unoccludedSky || lc.sunDirLux.w <= 0.0 || composed.a <= 0.032) {
    return composed;
  }
  let sunDir = lc.sunDirLux.xyz;
  let delta = dir - sunDir;
  let chordSq = dot(delta, delta);
  // Early-out outside ~5.6 deg solar corona cone (>99.5% of screen pixels take 3 ALU ops).
  if (chordSq >= 0.0096) {
    return composed;
  }

  let a0 = clamp(composed.a, 0.0, 1.0);
  let tau = -log(max(1e-4, 1.0 - min(a0, 0.9999)));
  let angleRad = sqrt(max(0.0, chordSq));

  // Physical optical-depth disc closure: translucent thin mist/cirrus (`a0 < 0.22`, `tau < 0.25`) transmits
  // the solar disc continuously via `1 - a0` (preventing horizontal flat-top guillotine cuts across the sun
  // in `13_incloud`), while optically thicker clouds (`0.22..0.68`) smoothly diffuse the disc into corona glare.
  let discBlock = smoothstep(0.22, 0.68, a0);
  var outRgb = composed.rgb;
  var outA = a0;

  let sunMu = dot(lc.localUp.xyz, sunDir);
  let camAltKm = max(0.0, lc.camForward.w * 0.001);
  let sunT = lcSampleTransmittance(camAltKm, sunMu);
  let beam = sunT * lc.sunColor.rgb * lc.sunDirLux.w;

  let shellPitch = chShellPitch();
  let rCore = 0.0090 + 3.2 * shellPitch;
  let rOuter = rCore + 0.015 + 2.5 * shellPitch;
  let stormMute = 1.0 - smoothstep(0.05, 0.35, lc.cloudWeather.y);
  // Close `outA` all the way to 1.0 across the solar disc even when `a0 in [0.985, 0.9999]` (prevents 1%
  // residual transmittance of the 10^8 cd/m^2 sun disc from punching a 23-px `(1312, 482)` bright fleck in `04_cloud_top`!).
  if (discBlock > 0.001 && angleRad < rOuter && a0 < 0.99995) {
    let discMask = 1.0 - smoothstep(rCore, rOuter, angleRad);
    let aNew = mix(a0, 1.0, discMask * discBlock);
    let dA = max(0.0, aNew - a0);
    if (dA > 1e-5) {
      let atmRay = atm_pixelRay(clamp(uv, vec2f(0.0), vec2f(1.0)));
      let skyL = max(vec3f(0.0), atm_skySample(atm_skyUv(atmRay, uv)).rgb * 65536.0);
      let lowSunAur = 1.0 - 0.72 * smoothstep(0.08, 0.55, sunMu);
      let aurW = (0.054 * exp(-chordSq / 0.00022) + 0.018 * exp(-chordSq / 0.00095)) * lowSunAur * exp(-0.92 * tau) * stormMute;
      let skyPlusAur = skyL + beam * aurW;
      let skyStored = chApplyFroxel(vec4f(skyPlusAur * invStorageScale, 1.0), 1e7, uv).rgb;
      outRgb += skyStored * dA;
      outA = aNew;
    }
  }

  // Strictly monotone soft through-cloud solar glare replacing the extinguished hard sticker disc.
  // Smoothly tapered to zero BEFORE the 0.0096 cone boundary and suppressed inside opaque rainstorms
  // so in-cloud storm cameras never see a ~500 px hard-edged bright white circle.
  let coneEdge = 1.0 - smoothstep(0.0042, 0.0094, chordSq);
  let inCloudOpaqueMute = 1.0 - smoothstep(0.75, 0.95, a0) * select(0.0, 1.0, lc.camForward.w >= lc.cloudGeom.x - 100.0 && lc.camForward.w <= lc.cloudGeom.x + lc.cloudGeom.y + 100.0);
  if (discBlock > 0.001 && tau < 5.0 && coneEdge > 0.001) {
    let spread = mix(0.012, 0.026, smoothstep(0.10, 2.4, tau));
    let wide = spread * 2.15;
    let coreLobe = exp(-chordSq / (spread * spread));
    let haloLobe = exp(-chordSq / (wide * wide));
    let cloudFwdT = exp(-0.95 * tau) * stormMute * inCloudOpaqueMute;
    let aerialCalm = mix(1.0, 0.72, smoothstep(1.6, 2.6, camAltKm));
    let coreGain = (0.22 * coreLobe + 0.020 * haloLobe) * aerialCalm * cloudFwdT * discBlock * coneEdge;
    outRgb += max(vec3f(0.0), beam * (coreGain * invStorageScale));
    // Preserve continuous C1 optical-depth band modulation across dense backlit cirrus/altocumulus sheets
    // in front of the low-sun aureole (`04_cloud_top` `[1120..1375, 396..587]`) while fading to 1.0 right across
    // the tight solar disc (`rOuter`) so `(1312, 483)` disc closure stays 100% seamless.
    let outsideDisc = smoothstep(rOuter, rOuter + 0.018, angleRad);
    let aureoleBandRelief = mix(1.0, mix(1.05, 0.72, smoothstep(0.24, 1.45, tau)), coneEdge * outsideDisc * smoothstep(0.18, 0.55, a0) * stormMute);
    outRgb *= aureoleBandRelief;
  }

  return vec4f(outRgb, clamp(outA, 0.0, 1.0));
}

@compute @workgroup_size(8, 8)
fn cloudHighShellsMain(@builtin(global_invocation_id) gid: vec3u) {
  let shellSize = vec2u(u32(ch.shellViewport.x + 0.5), u32(ch.shellViewport.y + 0.5));
  if (gid.x >= shellSize.x || gid.y >= shellSize.y) {
    return;
  }
  let px = vec2i(gid.xy);
  let lowSize = lc.viewport.xy;
  let sameDims = abs(ch.shellViewport.x - lowSize.x) < 0.5 && abs(ch.shellViewport.y - lowSize.y) < 0.5;
  let posXy = vec2f(px) + vec2f(0.5);
  let uv = posXy * ch.shellViewport.zw;

  // Conservative Reverse-Z scene depth check across this shell pixel's output footprint FIRST so
  // `chSampleLowCloud` knows whether opaque geometry actually clips the low-cloud deck (e.g. mountain
  // crests) vs sits strictly behind an aerial cloud sea (e.g. Earth's ocean below horizon).
  let outSize = lcScene.fieldFarOrigin.zw;
  let shellMatchesOut = abs(ch.shellViewport.x - outSize.x) < 0.5 && abs(ch.shellViewport.y - outSize.y) < 0.5;
  var hitsGround = false;
  var opaqueDistM = 2000000.0;
  var minSurfDistM = 2000000.0;
  var cellTouchesGeometry = false;
  if (shellMatchesOut) {
    let rd = textureLoad(sceneDepth, px, 0);
    if (rd > 0.0) {
      cellTouchesGeometry = true;
      let dSurf = chSurfaceDistFromRaw(posXy, rd, outSize);
      if (dSurf < 1e29) {
        hitsGround = true;
        opaqueDistM = dSurf;
        minSurfDistM = dSurf;
      }
    }
  } else {
    let outSizeI = vec2i(outSize);
    let scale = outSize * ch.shellViewport.zw;
    let ox0 = clamp(i32(floor(f32(px.x) * scale.x)), 0, outSizeI.x - 1);
    let oy0 = clamp(i32(floor(f32(px.y) * scale.y)), 0, outSizeI.y - 1);
    let ox1 = clamp(i32(ceil(f32(px.x + 1) * scale.x)) - 1, ox0, outSizeI.x - 1);
    let oy1 = clamp(i32(ceil(f32(px.y + 1) * scale.y)) - 1, oy0, outSizeI.y - 1);
    let d00 = textureLoad(sceneDepth, vec2i(ox0, oy0), 0);
    let d10 = textureLoad(sceneDepth, vec2i(ox1, oy0), 0);
    let d01 = textureLoad(sceneDepth, vec2i(ox0, oy1), 0);
    let d11 = textureLoad(sceneDepth, vec2i(ox1, oy1), 0);
    let minRaw = min(min(d00, d10), min(d01, d11));
    let maxRaw = max(max(d00, d10), max(d01, d11));
    let cPos = vec2f(f32(ox0 + ox1) * 0.5 + 0.5, f32(oy0 + oy1) * 0.5 + 0.5);
    cellTouchesGeometry = maxRaw > 0.0;
    if (maxRaw > 0.0) {
      let dNear = chSurfaceDistFromRaw(cPos, maxRaw, outSize);
      if (dNear < 1e29) {
        minSurfDistM = dNear;
      }
    }
    if (minRaw > 0.0) {
      let dSurf = chSurfaceDistFromRaw(cPos, minRaw, outSize);
      if (dSurf < 1e29) {
        hitsGround = true;
        opaqueDistM = dSurf;
      }
    }
  }

  let dir = chShellRayDir(uv);
  let softFadeM = max(1.0, lcScene.extra.x);
  let lowEnabled = ch.shellFlags.z > 0.5;
  let lowRay = lcViewRay(dir);
  // Bare 0 m WGS84 ocean/planet surface (`lowRay.ground > 0` or horizon tangent `lc.rayInfo.y`) lies strictly
  // below/behind all near-side cloud layers (`>= 700 m`) and is already analytically clipped by `lcViewRay` /
  // `chIntersectBand` — never let tessellated ocean depth mark aerial cloud pixels `!cellComplete` (`31_sunny`!)
  // or toggle 16-phase Halton depth flags along the sea horizon.
  let isPlanetLimbNear =
    (lowRay.ground > 0.0 && minSurfDistM >= lowRay.ground * 0.97 - 160.0) ||
    (lc.rayInfo.y > 15000.0 && minSurfDistM >= lc.rayInfo.y * 0.88);
  let isPlanetLimbAll =
    (lowRay.ground > 0.0 && opaqueDistM >= lowRay.ground * 0.97 - 160.0) ||
    (lc.rayInfo.y > 15000.0 && opaqueDistM >= lc.rayInfo.y * 0.88);
  let effTouchesGeometry = cellTouchesGeometry && !isPlanetLimbNear;
  let effHitsGround = hitsGround && !isPlanetLimbAll;
  let lowMaxExitM = select(0.0, max(lowRay.s0.y, lowRay.s1.y), lowEnabled);
  let lowClippedByGround = effHitsGround && lowMaxExitM > 0.0 && opaqueDistM < lowMaxExitM + softFadeM * 2.0;

  var lowSamp = ChLowSample(vec4f(0.0), -1.0, vec4f(1.0, 0.0, 0.0, 1.0), 0.0, true, true);
  if (lowEnabled) {
    lowSamp = chSampleLowCloud(uv, lowSize, sameDims, px, lowClippedByGround, opaqueDistM);
  }
  let lowCol = chSanitizeCloud(lowSamp.color);
  let camH = lc.camForward.w;
  // Require ALL 4 low-cloud taps to be opaque before early-outing so 720p pixels straddling a 432p cloud edge
  // never prematurely skip mid/high clouds!
  let lowFullyOpaque = lowEnabled && lowSamp.minAlpha >= 0.996;

  // Determine whether geometry in this cell actually clips any cloud layer (low or mid/high) vs lies
  // strictly behind the cloud deck (e.g. ocean/terrain beneath aerial clouds at 5500m/7200m!).
  // Guard behind `effTouchesGeometry || effHitsGround` to skip 2x sphere-root solves on pure sky/ocean.
  var maxCloudExitM = lowMaxExitM;
  if (ch.shellFlags.x > 0.5 && (effTouchesGeometry || effHitsGround)) {
    let highBot = lcSphereRoots(dir, ch.shellBounds.x);
    let highOuter = lcSphereRoots(dir, ch.shellBounds.y);
    var highExitM = 0.0;
    if (camH < ch.shellBounds.x) {
      if (highBot.y > 0.0 && highOuter.y > highBot.y && !(lowRay.ground > 0.0 && lowRay.ground <= highBot.y)) {
        highExitM = select(highOuter.y, min(highOuter.y, lowRay.ground), lowRay.ground > 0.0);
      }
    } else if (camH <= ch.shellBounds.y) {
      // Looking downward from inside [hBot, hTop]: ray exits the shell floor at `highBot.x` and only re-enters
      // on the far side of the chord (`highBot.y`) if the solid Earth does not block it first!
      if (highBot.x > 0.0) {
        if (lowRay.ground > 0.0 && lowRay.ground <= highBot.y) {
          highExitM = min(highBot.x, lowRay.ground);
        } else {
          highExitM = select(highOuter.y, min(highOuter.y, lowRay.ground), lowRay.ground > 0.0);
        }
      } else if (highOuter.y > 0.0) {
        highExitM = select(highOuter.y, min(highOuter.y, lowRay.ground), lowRay.ground > 0.0);
      }
    } else if (highOuter.x > 0.0 && !(lowRay.ground > 0.0 && lowRay.ground <= highOuter.x)) {
      if (highBot.x > 0.0 && lowRay.ground > 0.0 && lowRay.ground <= highBot.y) {
        highExitM = min(highBot.x, lowRay.ground);
      } else {
        highExitM = select(highOuter.y, min(highOuter.y, lowRay.ground), lowRay.ground > 0.0);
      }
    }
    maxCloudExitM = max(maxCloudExitM, highExitM);
  }
  let cellClipsClouds = effTouchesGeometry && maxCloudExitM > 0.0 && minSurfDistM < maxCloudExitM + softFadeM * 2.0;
  let groundClipsClouds = effHitsGround && maxCloudExitM > 0.0 && opaqueDistM < maxCloudExitM + softFadeM * 2.0;
  // When `!cellClipsClouds` (this 720p cell touches zero cloud-clipping geometry) and `chSampleLowCloud`
  // had at least one complete sky tap (`anyComplete`, already filtering out `!ok` taps via `cw=1e-5`),
  // this cell IS a complete unclipped sky sample — preventing an artificial +3.3px incomplete dead zone
  // outside diagonal mountain crests during camera pans (`mf4_storm_ridge27_pan`).
  let cellComplete = (!lowEnabled || lowSamp.anyComplete) && !cellClipsClouds;
  // Never propagate a clipped cut-distance onto a cell that straddled sky (`cellClipsClouds && !groundClipsClouds`)
  // and therefore rendered unclipped bright sky clouds; otherwise Partial bilateral upsampling contaminates
  // mountain crests with 8-10 px bright stair-step halos.
  let cellCut = select(select(lowSamp.compInfo.g, 0.0, cellClipsClouds), chEncodeCutDist(opaqueDistM), groundClipsClouds);
  let outMeta = select(vec4f(0.0, cellCut, 0.0, 1.0), vec4f(1.0, 0.0, 0.0, 1.0), cellComplete);

  let invStorageScale = 1.0 / max(1e-6, lc.mieExtinction.w);

  // Immediate fast path when mid/high inactive or completely occluded behind opaque low clouds below mid shell.
  if (ch.shellFlags.x < 0.5 || (lowFullyOpaque && camH < ch.shellBounds.x)) {
    let fastCol = chSanitizeCloud(chDiffuseSolarDisc(
      chApplyFroxel(lowCol, lowSamp.dist, uv),
      dir,
      uv,
      invStorageScale,
      cellComplete
    ));
    let fastSignal = select(0.0, 1.0, fastCol.a > 0.0005 || any(fastCol.rgb > vec3f(1e-5)));
    textureStore(chComposedOut, px, fastCol);
    textureStore(chComposedCompleteOut, px, vec4f(outMeta.rg, fastSignal, outMeta.a));
    return;
  }

  // Fast skip for foreground ground/ocean/mountain pixels strictly in front of all mid/high shells.
  // Reuse `lowRay.ground` (`lcSphereRoots(dir, 0.0).x`, where `x > 0 => y >= x > 0` for `camH >= 0`).
  let hitsEarth = lowRay.ground > 0.0;
  let effectiveGroundT = select(opaqueDistM, min(opaqueDistM, lowRay.ground), hitsEarth);
  let effectiveHitsGround = hitsGround || hitsEarth;
  if (effectiveHitsGround && camH < ch.shellBounds.x) {
    let minShellRoot = lcSphereRoots(dir, ch.shellBounds.x);
    if (minShellRoot.y <= 0.0 || effectiveGroundT <= minShellRoot.y) {
      let gndCol = chSanitizeCloud(chApplyFroxel(lowCol, lowSamp.dist, uv));
      let gndSignal = select(0.0, 1.0, gndCol.a > 0.0005 || any(gndCol.rgb > vec3f(1e-5)));
      textureStore(chComposedOut, px, gndCol);
      textureStore(chComposedCompleteOut, px, vec4f(outMeta.rg, gndSignal, outMeta.a));
      return;
    }
  }

  let shaderTier = u32(ch.shellFlags.w + 0.5);
  let isLowTier = shaderTier >= 3u;
  let isUltraOrRef = shaderTier <= 1u;

  let lowHasSignal = lowEnabled && (lowCol.a > 0.0001 || any(lowCol.rgb > vec3f(1e-6)));
  let lowDist = select(-1.0, lowSamp.dist, lowHasSignal);
  let hasLowDepth = lowHasSignal && lowDist >= 0.0;
  gFgLowDist = lowDist;
  gFgLowScatter = select(0.0, smoothstep(0.45, 0.88, lowCol.a), hasLowDepth);

  let emptyHit = ChShellHit(vec3f(0.0), 0.0, -1.0);
  var hits = array<ChShellHit, 4>(emptyHit, emptyHit, emptyHit, emptyHit);
  var hitCount = 0u;
  for (var sh = 0u; sh < CH_SHELL_COUNT; sh++) {
    let pair = chEvalShell(
      ch.shells[sh], uv, dir, effectiveHitsGround, effectiveGroundT,
      lowFullyOpaque, isLowTier, isUltraOrRef
    );
    if (pair.h0.dist >= 0.0 && pair.h0.alpha > 0.000005) {
      hits[hitCount] = pair.h0;
      hitCount += 1u;
    }
    if (pair.h1.dist >= 0.0 && pair.h1.alpha > 0.000005) {
      hits[hitCount] = pair.h1;
      hitCount += 1u;
    }
    // Front-to-back opacity early-out: when below CM/CH and combined foreground transmittance is < 1 LSB, skip CH.
    if (sh == 0u && camH < ch.shellBounds.x) {
      let fgTrans = (1.0 - select(0.0, lowSamp.minAlpha, lowEnabled)) * (1.0 - pair.h0.alpha);
      if (fgTrans < 0.0045) {
        break;
      }
    }
  }
  gFgBandScatter = 0.0;

  // Sort active shell hits back-to-front (largest distance first; 0-1 compares in >95% of pixels).
  if (hitCount == 2u) {
    if (hits[1].dist > hits[0].dist) {
      let tmp = hits[0];
      hits[0] = hits[1];
      hits[1] = tmp;
    }
  } else if (hitCount > 2u) {
    for (var i = 0u; i + 1u < hitCount; i++) {
      for (var j = i + 1u; j < hitCount; j++) {
        if (hits[j].dist > hits[i].dist) {
          let tmp = hits[i];
          hits[i] = hits[j];
          hits[j] = tmp;
        }
      }
    }
  }

  let lowFrox = select(lowCol, chApplyFroxel(lowCol, lowDist, uv), lowHasSignal);

  var composed = vec4f(0.0);
  var lowDone = !lowHasSignal;
  // Smoothly taper distant background shell hits across the 0.22-deg Earth-horizon tangent margin so
  // `hitsEarth` flipping true at `y = 1017` inside translucent foreground clouds (`13b_dusk`) never draws a 1-px line!
  let rObsLimb = lc.planet.x + max(0.0, camH);
  let horizMuLimb = -sqrt(max(0.0, max(0.0, camH) * (2.0 * lc.planet.x + max(0.0, camH)))) / rObsLimb;
  let earthLimbFade = select(1.0, smoothstep(-0.0004, 0.0038, dot(dir, lc.localUp.xyz) - horizMuLimb), camH < ch.shellBounds.x);
  for (var k = 0u; k < hitCount; k++) {
    var h = hits[k];
    if (earthLimbFade < 1.0 && h.dist > 45000.0) {
      let fLimb = mix(1.0, earthLimbFade, smoothstep(45000.0, 85000.0, h.dist));
      h.rad *= fLimb;
      h.alpha *= fLimb;
    }
    if (!lowDone && hasLowDepth && h.dist < lowDist) {
      composed = chBlendPremulOver(lowFrox, composed);
      lowDone = true;
    }
    var hStored = chApplyFroxel(
      vec4f(max(vec3f(0.0), h.rad) * invStorageScale, clamp(h.alpha, 0.0, 1.0)),
      h.dist,
      uv
    );
    if (!lowDone && hasLowDepth && h.dist > lowDist && lowCol.a > 0.42) {
      let fgVeil = smoothstep(0.42, 0.86, lowCol.a);
      let hSoftRgb = mix(hStored.rgb, vec3f(mzLuma(hStored.rgb)) * vec3f(0.95, 0.95, 1.01), 0.18 * fgVeil);
      hStored = vec4f(hSoftRgb, hStored.a);
    }
    composed = chBlendPremulOver(hStored, composed);
  }
  if (!lowDone) {
    composed = chBlendPremulOver(lowFrox, composed);
  }

  composed = chDiffuseSolarDisc(composed, dir, uv, invStorageScale, !effectiveHitsGround);
  let sanComposed = chSanitizeCloud(composed);
  let hasSignal = select(0.0, 1.0, sanComposed.a > 0.0005 || any(sanComposed.rgb > vec3f(1e-5)));

  textureStore(chComposedOut, px, sanComposed);
  textureStore(chComposedCompleteOut, px, vec4f(outMeta.rg, hasSignal, outMeta.a));
}
