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
