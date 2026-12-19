import { Cartesian3, Ellipsoid } from '@cesium/core';
import type {
  UnifiedCloudAuditViewMode,
  UnifiedCloudFrameCamera,
  UnifiedCloudFrameLight,
} from '../../src/render/features/volume/unifiedClouds/UnifiedCloudRenderer.js';
import type { UnifiedCloudSettings } from '../../src/shared/volume/UnifiedClouds.js';

/** Fixed geographic anchor for the audit alpine ridge & penetrating architectural towers (WGS84). */
export const AUDIT_MOUNTAIN_ANCHOR = {
  longitude: 26.82,
  latitude: 2.97,
  altitude: 0,
} as const;

/** Default camera positioned to view both peaks and sharp towers slicing cleanly through the cloud sea. */
export const AUDIT_MOUNTAIN_CAMERA = {
  longitude: 26.755,
  latitude: 2.935,
  altitude: 2580,
  headingDeg: 58,
  pitchDeg: -5,
  fovDeg: 52,
} as const;

const AUDIT_SCENE_UNIFORM_BYTES = 336;

const AUDIT_SKY_OCEAN_WGSL = /* wgsl */ `
struct AuditSceneUniforms {
  invProj: mat4x4f,
  invViewRot: mat4x4f,
  proj: mat4x4f,
  anchorOriginEC: vec4f,
  anchorEastEC: vec4f,
  anchorNorthEC: vec4f,
  anchorUpEC: vec4f,
  camUpHeight: vec4f,
  sunDirLux: vec4f,
  moonDirLux: vec4f,
  viewportFlags: vec4f,
  mapScaleRadius: vec4f,
};

@group(0) @binding(0) var<uniform> u: AuditSceneUniforms;
@group(0) @binding(1) var earthMapTex: texture_2d<f32>;
@group(0) @binding(2) var earthSampler: sampler;

struct FsVertOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn vsFullscreen(@builtin(vertex_index) vid: u32) -> FsVertOut {
  let x = f32((vid << 1u) & 2u) * 2.0 - 1.0;
  let y = 1.0 - f32(vid & 2u) * 2.0;
  var out: FsVertOut;
  out.pos = vec4f(x, y, 0.0, 1.0);
  out.uv = vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5);
  return out;
}

struct SkyOceanOut {
  @location(0) color: vec4f,
  @builtin(frag_depth) depth: f32,
};

fn sphereRayRoots(rCam: f32, mu: f32, rSurf: f32) -> vec2f {
  let b = rCam * mu;
  let c = rCam * rCam - rSurf * rSurf;
  let disc = b * b - c;
  if (disc < 0.0) {
    return vec2f(-1.0, -1.0);
  }
  let sq = sqrt(disc);
  return vec2f(-b - sq, -b + sq);
}

fn sphereRayHit(rCam: f32, mu: f32, rSurf: f32) -> f32 {
  let roots = sphereRayRoots(rCam, mu, rSurf);
  if (roots.x > 0.0) {
    return roots.x;
  }
  return select(-1.0, roots.y, roots.y > 0.0);
}

@fragment fn fsSkyOcean(in: FsVertOut) -> SkyOceanOut {
  let ndc = vec2f(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0);
  let viewH = u.invProj * vec4f(ndc, 0.5, 1.0);
  let dirEC = normalize(viewH.xyz / max(1e-6, abs(viewH.w)));
  let dirW = normalize((u.invViewRot * vec4f(dirEC, 0.0)).xyz);

  let camUp = normalize(u.camUpHeight.xyz);
  let camH = max(0.0, u.camUpHeight.w);
  let sunDir = u.sunDirLux.xyz;
  let sunLux = u.sunDirLux.w;
  let moonDir = u.moonDirLux.xyz;
  let moonLux = u.moonDirLux.w;

  let dirMappedRaw = dirW * u.mapScaleRadius.xyz;
  let mapFactor = max(1e-6, length(dirMappedRaw));
  let dirMapped = dirMappedRaw / mapFactor;

  let sunMu = dot(camUp, sunDir);
  let dirMu = dot(camUp, dirMapped);
  let spaceW = smoothstep(18000.0, 95000.0, camH);
  let isNight = sunLux <= 0.0 || sunMu < -0.06;
  let lowSun = select(1.0 - smoothstep(0.02, 0.34, max(0.0, sunMu)), 0.0, isNight);
  let dayW = select(smoothstep(-0.06, 0.14, sunMu), 0.0, isNight);

  let zenithDay = mix(vec3f(0.055, 0.155, 0.44), vec3f(0.015, 0.052, 0.19), smoothstep(1000.0, 22000.0, camH));
  let horizDay = mix(vec3f(0.46, 0.64, 0.88), vec3f(1.15, 0.54, 0.24), lowSun * 0.82);
  let zenithNight = vec3f(0.004, 0.008, 0.022);
  let horizNight = vec3f(0.018, 0.032, 0.065);

  let zenithCol = mix(zenithNight, zenithDay, dayW);
  let horizCol = mix(horizNight, horizDay, dayW);
  let skyGrad = pow(1.0 - clamp(dirMu, 0.0, 1.0), 3.2);
  let stratDark = exp(-max(0.0, camH - 8000.0) / 14500.0);
  var skyCol = mix(zenithCol, horizCol, skyGrad) * (1.0 - spaceW) * stratDark;

  // Solve ground & atmosphere hits in the exact mapped sphere space (rPlanet = bottomRadius = 6360 km)
  // used by UnifiedCloudRenderer, then divide by mapFactor before writing Reverse-Z EC depth so
  // unifiedCloudSceneComposite's opaqueDistM = dot(positionEC, dirEc) * mapFactor matches tHitMapped 1:1.
  let rPlanet = max(1000.0, u.mapScaleRadius.w);
  let rCam = rPlanet + camH;

  // Orbital blue Rayleigh atmospheric limb halo around the curved Earth silhouette against pitch-black space.
  if (spaceW > 0.01) {
    let rAtmo = rPlanet + 125000.0;
    let atmoRoots = sphereRayRoots(rCam, dirMu, rAtmo);
    if (atmoRoots.y > 0.0) {
      let tEnter = max(0.0, atmoRoots.x);
      let tMid = 0.5 * (tEnter + atmoRoots.y);
      let pClosest = camUp * (rCam / rPlanet) + dirMapped * (tMid / rPlanet);
      let minAltM = max(0.0, (length(pClosest) - 1.0) * rPlanet);
      let limbUp = normalize(pClosest);
      let limbSun = smoothstep(-0.14, 0.24, dot(limbUp, sunDir));
      let limbGlow = exp(-minAltM / 18500.0) * (1.0 - exp(-(atmoRoots.y - tEnter) / 280000.0));
      let limbCol = mix(vec3f(0.24, 0.54, 1.15), vec3f(1.15, 0.52, 0.22), (1.0 - smoothstep(-0.04, 0.18, dot(limbUp, sunDir))) * 0.65);
      skyCol += limbCol * limbGlow * limbSun * 1.45 * spaceW;
    }
  }

  // Subtle solar/lunar forward Mie glow & crisp disk.
  if (sunLux > 0.0 && (sunMu > -0.08 || spaceW > 0.25)) {
    let cosS = max(0.0, dot(dirMapped, sunDir));
    let sunVis = mix(dayW, 1.0, spaceW);
    let sunMie = (pow(cosS, 14.0) * (0.28 + 0.85 * lowSun) + pow(cosS, 240.0) * (0.8 + 1.8 * lowSun)) * (1.0 - spaceW * 0.85);
    let sunTint = mix(vec3f(1.0, 0.97, 0.90), vec3f(1.45, 0.62, 0.22), lowSun * (1.0 - spaceW));
    skyCol += sunTint * sunMie * sunVis;
    let disk = smoothstep(0.99992, 0.999985, cosS);
    skyCol += sunTint * disk * 18.0 * sunVis;
  }
  if (moonLux > 0.0 && isNight) {
    let cosM = max(0.0, dot(dirMapped, moonDir));
    let moonGlow = pow(cosM, 28.0) * 0.08 + pow(cosM, 380.0) * 0.28;
    skyCol += vec3f(0.75, 0.88, 1.18) * moonGlow;
    let mDisk = smoothstep(0.99992, 0.999985, cosM);
    skyCol += vec3f(0.92, 0.96, 1.12) * mDisk * 1.6;
  }

  let tHitMapped = sphereRayHit(rCam, dirMu, rPlanet);
  if (tHitMapped > 1.0) {
    let tHitEc = tHitMapped / mapFactor;
    let hitEC = dirEC * tHitEc;
    let nearVal = u.proj[3].z;
    // Widen min Reverse-Z clamp to 1e-12 so 9,999 km orbital limb (~15,072 km, revZ ~ 6.6e-8) never clips!
    let revZ = clamp(nearVal / max(1.0, -hitEC.z), 1e-12, 1.0);

    // Exact WGS84 geodetic Earth surface direction for Esri World_Imagery 4K sampling at all altitudes (0 m -> 9,999 km).
    let gUp = normalize(camUp * (rCam / rPlanet) + dirMapped * (tHitMapped / rPlanet));
    let earthDims = textureDimensions(earthMapTex, 0);
    var albedo = vec3f(0.018, 0.055, 0.115);
    var oceanMask = 1.0;
    if (earthDims.x > 2u) {
      let nGeo = normalize(vec3f(gUp.xy, gUp.z * (6378137.0 / 6356752.314245)));
      let latE = asin(clamp(nGeo.z, -1.0, 1.0));
      let lonE = atan2(gUp.y, gUp.x);
      let uE = fract(lonE * (0.5 / 3.14159265359) + 0.5);
      let vE = clamp(0.5 - latE * (1.0 / 3.14159265359), 0.0005, 0.9995);
      let eSamp = textureSampleLevel(earthMapTex, earthSampler, vec2f(uE, vE), 0.0);
      oceanMask = clamp(eSamp.a, 0.0, 1.0);
      let esriLin = pow(max(eSamp.rgb, vec3f(0.0)), vec3f(2.2));
      let landBoost = esriLin * vec3f(1.16, 1.12, 1.06);
      let oceanBoost = max(esriLin * vec3f(0.70, 1.04, 1.42), vec3f(0.008, 0.028, 0.078));
      albedo = mix(landBoost, oceanBoost, oceanMask);
    }

    let muSunG = dot(gUp, sunDir);
    let muViewG = max(0.05, abs(dot(gUp, dirMapped)));
    let sunLitG = select(max(0.0, muSunG), 0.0, sunLux <= 0.0);
    let twiG = select(smoothstep(-0.10, 0.14, muSunG), 0.0, sunLux <= 0.0);
    let sunTintG = mix(vec3f(1.25, 1.22, 1.18), vec3f(1.55, 0.72, 0.34), (1.0 - smoothstep(0.02, 0.32, max(0.0, muSunG))) * 0.78);
    let ambG = mix(vec3f(0.006, 0.010, 0.022), vec3f(0.18, 0.28, 0.48), twiG);
    var earthLit = albedo * (sunTintG * sunLitG * 2.15 + ambG);

    if (oceanMask > 0.02 && sunLitG > 0.01) {
      let halfV = normalize(sunDir - dirMapped);
      let ndh = max(0.0, dot(gUp, halfV));
      let fres = 0.12 + 0.88 * pow(1.0 - muViewG, 4.2);
      let specPow = mix(900.0, 2600.0, spaceW);
      let spec = pow(ndh, specPow) * 1.10 * fres * oceanMask * sunLitG;
      earthLit += sunTintG * spec;
    }

    // Physical low-altitude aerial perspective transitions smoothly to crisp orbital Rayleigh limb scatter
    // (never washes out the 450 km / 2453 km globe into flat grey-blue haze!).
    let lowHaze = clamp(1.0 - exp(-tHitMapped * 0.000014), 0.0, 0.86) * (1.0 - spaceW);
    let lowRes = mix(earthLit, horizCol * 0.80, lowHaze);
    let orbRayleigh = pow(1.0 - muViewG, 2.8) * twiG;
    let orbRes = earthLit * mix(vec3f(1.0), vec3f(0.86, 0.94, 1.04), orbRayleigh * 0.45) +
      vec3f(0.14, 0.34, 0.78) * (0.08 * twiG + 0.62 * orbRayleigh);
    let earthFinal = mix(lowRes, orbRes, spaceW);
    return SkyOceanOut(vec4f(max(vec3f(0.0), earthFinal), 1.0), revZ);
  }

  return SkyOceanOut(vec4f(max(vec3f(0.0), skyCol), 1.0), 0.0);
}
`;

const AUDIT_MOUNTAIN_WGSL = /* wgsl */ `
struct AuditSceneUniforms {
  invProj: mat4x4f,
  invViewRot: mat4x4f,
  proj: mat4x4f,
  anchorOriginEC: vec4f,
  anchorEastEC: vec4f,
  anchorNorthEC: vec4f,
  anchorUpEC: vec4f,
  camUpHeight: vec4f,
  sunDirLux: vec4f,
  moonDirLux: vec4f,
  viewportFlags: vec4f,
  mapScaleRadius: vec4f,
};

@group(0) @binding(0) var<uniform> u: AuditSceneUniforms;
@group(0) @binding(1) var earthMapTex: texture_2d<f32>;
@group(0) @binding(2) var earthSampler: sampler;

struct MeshVertIn {
  @location(0) posEnu: vec3f,
  @location(1) normalEnu: vec3f,
  @location(2) albedo: vec3f,
  @location(3) kind: f32,
};

struct MeshVertOut {
  @builtin(position) clipPos: vec4f,
  @location(0) posEnu: vec3f,
  @location(1) normalW: vec3f,
  @location(2) albedo: vec3f,
  @location(3) kind: f32,
  @location(4) distM: f32,
};

@vertex fn vsMountain(v: MeshVertIn) -> MeshVertOut {
  let posEC =
    u.anchorOriginEC.xyz +
    u.anchorEastEC.xyz * v.posEnu.x +
    u.anchorNorthEC.xyz * v.posEnu.y +
    u.anchorUpEC.xyz * v.posEnu.z;
  let normEC = normalize(
    u.anchorEastEC.xyz * v.normalEnu.x +
    u.anchorNorthEC.xyz * v.normalEnu.y +
    u.anchorUpEC.xyz * v.normalEnu.z
  );
  let normW = normalize((u.invViewRot * vec4f(normEC, 0.0)).xyz);
  var out: MeshVertOut;
  out.clipPos = u.proj * vec4f(posEC, 1.0);
  out.posEnu = v.posEnu;
  out.normalW = normW;
  out.albedo = v.albedo;
  out.kind = v.kind;
  out.distM = length(posEC);
  return out;
}

@fragment fn fsMountain(in: MeshVertOut) -> @location(0) vec4f {
  let nW = normalize(in.normalW);
  let camUp = normalize(u.camUpHeight.xyz);
  let sunDir = u.sunDirLux.xyz;
  let sunLux = u.sunDirLux.w;
  let moonDir = u.moonDirLux.xyz;
  let moonLux = u.moonDirLux.w;
  let sunMu = dot(camUp, sunDir);
  let isNight = sunLux <= 0.0 || sunMu < -0.06;
  let lowSun = select(1.0 - smoothstep(0.02, 0.34, max(0.0, sunMu)), 0.0, isNight);
  let dayW = select(smoothstep(-0.06, 0.14, sunMu), 0.0, isNight);

  var baseAlb = in.albedo;
  if (in.kind > 0.5) {
    // Crisp architectural floor bands & vertical mullions for high-contrast depth-edge inspection.
    let bandZ = fract(in.posEnu.z / 38.0);
    let bandH = fract((in.posEnu.x + in.posEnu.y) / 28.0);
    let windowGrid = smoothstep(0.16, 0.22, bandZ) * (1.0 - smoothstep(0.76, 0.82, bandZ)) *
      smoothstep(0.12, 0.18, bandH) * (1.0 - smoothstep(0.82, 0.88, bandH));
    baseAlb = mix(baseAlb * 1.15, baseAlb * 0.38, windowGrid);
    // Bright aviation warning stripe near tower crowns.
    if (in.posEnu.z > 2920.0 && fract(in.posEnu.z / 120.0) > 0.65) {
      baseAlb = vec3f(0.86, 0.14, 0.09);
    }
  } else {
    // High-frequency alpine rock facets & snow ridges so peaks look sculpted rather than low-poly smooth.
    let f1 = sin(in.posEnu.x * 0.0085 + in.posEnu.y * 0.0062) * cos(in.posEnu.z * 0.016);
    let f2 = sin(in.posEnu.x * 0.023 - in.posEnu.y * 0.019 + in.posEnu.z * 0.038);
    let strata = 0.86 + 0.14 * f1 + 0.07 * f2;
    baseAlb *= strata;
  }

  let lightDir = select(sunDir, moonDir, isNight);
  let ndl = max(0.0, dot(nW, lightDir));
  let hemi = 0.5 + 0.5 * dot(nW, camUp);
  let sunCol = mix(vec3f(1.22, 1.18, 1.12), vec3f(1.65, 0.72, 0.30), lowSun);
  let skyAmb = mix(vec3f(0.012, 0.022, 0.048), mix(vec3f(0.24, 0.36, 0.62), vec3f(0.45, 0.30, 0.26), lowSun * 0.6), dayW);
  let directCol = select(sunCol * dayW, vec3f(0.14, 0.18, 0.26), isNight);

  // Subtle cloud-deck self-shadow attenuation on lower mountain slopes when ground cloud shadow is enabled.
  let shadowOn = u.viewportFlags.w < 0.5;
  let slopeShadow = select(1.0, mix(0.68, 1.0, smoothstep(1450.0, 2750.0, in.posEnu.z)), shadowOn && !isNight);
  let lit = baseAlb * (directCol * ndl * slopeShadow + skyAmb * (0.35 + 0.65 * hemi));

  // Distance aerial perspective matching sky horizon so distant ridges sit seamlessly inside the atmosphere.
  let horizCol = mix(vec3f(0.018, 0.032, 0.065), mix(vec3f(0.46, 0.64, 0.88), vec3f(1.15, 0.54, 0.24), lowSun * 0.82), dayW);
  let hazeRate = mix(0.000024, 0.000010, smoothstep(1000.0, 3800.0, in.posEnu.z));
  let hazeW = clamp(1.0 - exp(-in.distM * hazeRate), 0.0, 0.85);
  let finalCol = mix(lit, horizCol * 0.76, hazeW);
  return vec4f(max(vec3f(0.0), finalCol), 1.0);
}
`;

const AUDIT_PRESENT_WGSL = /* wgsl */ `
struct PresentUniforms {
  flags: vec4f,
};

@group(0) @binding(0) var<uniform> p: PresentUniforms;
@group(0) @binding(1) var hdrTex: texture_2d<f32>;

struct FsVertOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn vsPresent(@builtin(vertex_index) vid: u32) -> FsVertOut {
  let x = f32((vid << 1u) & 2u) * 2.0 - 1.0;
  let y = 1.0 - f32(vid & 2u) * 2.0;
  var out: FsVertOut;
  out.pos = vec4f(x, y, 0.0, 1.0);
  out.uv = vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5);
  return out;
}

fn agxContrast(x: vec3f) -> vec3f {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}

fn toneMapAgx(col: vec3f) -> vec3f {
  let agxMat = mat3x3f(
    vec3f(0.842479062253094, 0.0423282422610123, 0.0423756549057051),
    vec3f(0.0784335999999992, 0.878468636469772, 0.0784336),
    vec3f(0.0792237451477643, 0.0791661274605434, 0.879142973793104)
  );
  let agxInv = mat3x3f(
    vec3f(1.19687900512017, -0.0528968517574562, -0.0529716355144438),
    vec3f(-0.0980208811401368, 1.15190312990417, -0.0980434501171241),
    vec3f(-0.0990297440797205, -0.0989611768448433, 1.15107367264116)
  );
  var v = agxMat * max(col, vec3f(1e-7));
  v = clamp((log2(v) - (-12.47393)) / (4.026069 - (-12.47393)), vec3f(0.0), vec3f(1.0));
  v = agxContrast(v);
  let luma = dot(v, vec3f(0.2126, 0.7152, 0.0722));
  v = pow(max(v, vec3f(0.0)), vec3f(1.16));
  v = vec3f(luma) + (v - vec3f(luma)) * 1.16;
  return clamp(pow(clamp(agxInv * v, vec3f(0.0), vec3f(1.0)), vec3f(2.2)), vec3f(0.0), vec3f(1.0));
}

fn linearToSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.4)) - vec3f(0.055);
  return select(hi, lo, c <= vec3f(0.0031308));
}

fn loadSrgb(px: vec2i, dims: vec2i) -> vec3f {
  let c = clamp(px, vec2i(0), dims - vec2i(1));
  let hdr = max(vec3f(0.0), textureLoad(hdrTex, c, 0).rgb);
  return linearToSrgb(toneMapAgx(hdr));
}

fn srgbLuma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.299, 0.587, 0.114));
}

@fragment fn fsPresent(in: FsVertOut) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(hdrTex));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), dims - vec2i(1));
  let hdr = textureLoad(hdrTex, px, 0).rgb;
  if (p.flags.x > 1.5) {
    return vec4f(clamp(hdr, vec3f(0.0), vec3f(1.0)), 1.0);
  }
  let cM = linearToSrgb(toneMapAgx(max(vec3f(0.0), hdr)));
  let cN = loadSrgb(px + vec2i(0, -1), dims);
  let cS = loadSrgb(px + vec2i(0, 1), dims);
  let cW = loadSrgb(px + vec2i(-1, 0), dims);
  let cE = loadSrgb(px + vec2i(1, 0), dims);
  let lM = srgbLuma(cM);
  let lN = srgbLuma(cN);
  let lS = srgbLuma(cS);
  let lW = srgbLuma(cW);
  let lE = srgbLuma(cE);
  let lMin = min(lM, min(min(lN, lS), min(lW, lE)));
  let lMax = max(lM, max(max(lN, lS), max(lW, lE)));
  let lRange = lMax - lMin;

  var srgb = cM;
  // Crisp edge-only FXAA pass: smooths 1-px diagonal staircases on mountain ridges & tower silhouettes
  // while leaving low-contrast cloud billows and clear sky completely untouched.
  if (lRange >= max(0.042, lMax * 0.145)) {
    let cNW = loadSrgb(px + vec2i(-1, -1), dims);
    let cNE = loadSrgb(px + vec2i(1, -1), dims);
    let cSW = loadSrgb(px + vec2i(-1, 1), dims);
    let cSE = loadSrgb(px + vec2i(1, 1), dims);
    let lNW = srgbLuma(cNW);
    let lNE = srgbLuma(cNE);
    let lSW = srgbLuma(cSW);
    let lSE = srgbLuma(cSE);

    let edgeH = abs((lNW + lNE) - 2.0 * lN) + 2.0 * abs((lW + lE) - 2.0 * lM) + abs((lSW + lSE) - 2.0 * lS);
    let edgeV = abs((lNW + lSW) - 2.0 * lW) + 2.0 * abs((lN + lS) - 2.0 * lM) + abs((lNE + lSE) - 2.0 * lE);
    let isHoriz = edgeH >= edgeV;

    let gradPos = select(abs(lE - lM), abs(lS - lM), isHoriz);
    let gradNeg = select(abs(lW - lM), abs(lN - lM), isHoriz);
    let perpCol = select(
      select(cW, cE, gradPos >= gradNeg),
      select(cN, cS, gradPos >= gradNeg),
      isHoriz
    );
    let tanAvg = select((cN + cS) * 0.5, (cW + cE) * 0.5, isHoriz);
    let diagAvg = (cNW + cNE + cSW + cSE) * 0.25;
    let avgLuma = (lN + lS + lW + lE) * 0.25;
    let subpix = clamp(abs(avgLuma - lM) / max(1e-4, lRange), 0.0, 1.0);
    let subpixSmooth = subpix * subpix * (3.0 - 2.0 * subpix);
    let edgeBlend = clamp(subpixSmooth * 0.62, 0.0, 0.58);
    let dirCol = mix(perpCol, mix(tanAvg, diagAvg, 0.35), 0.38);
    srgb = mix(cM, dirCol, edgeBlend);
  }

  let ign = fract(52.9829189 * fract(dot(in.pos.xy, vec2f(0.06711056, 0.00583715))));
  let dither = (ign - 0.5) * (1.0 / 255.0);
  return vec4f(clamp(srgb + vec3f(dither), vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

function hash2(ix: number, iy: number): number {
  const n = Math.sin(ix * 127.1 + iy * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function valueNoise2(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function ridgeFbm(x: number, y: number): number {
  let sum = 0;
  let amp = 0.55;
  let freq = 1.0;
  for (let i = 0; i < 4; i++) {
    const n = 1.0 - Math.abs(valueNoise2(x * freq, y * freq) * 2.0 - 1.0);
    sum += n * n * amp;
    freq *= 2.12;
    amp *= 0.48;
  }
  return sum;
}

function mountainElevationM(e: number, n: number): number {
  // Primary Matterhorn-style spire right along the Mountain Cross sightline (summit ~3950 m)
  const dA = Math.hypot((e - 120) / 2550, (n - 350) / 2250);
  const peakA = 3550 * Math.exp(-dA * dA * 1.45);
  // Secondary left peak slicing foreground/midground clouds (~3350 m)
  const dB = Math.hypot((e + 3150) / 2300, (n - 900) / 2100);
  const peakB = 2980 * Math.exp(-dB * dB * 1.55);
  // Tall rear right massif (~4320 m) for clouds-in-front + clouds-behind depth layering
  const dC = Math.hypot((e - 3600) / 2900, (n - 2100) / 2700);
  const peakC = 3920 * Math.exp(-dC * dC * 1.38);
  // Foreground ridge shoulder supporting the architectural penetration towers (~1650 m)
  const dD = Math.hypot((e + 1100) / 3400, (n + 1750) / 2600);
  const ridgeD = 1520 * Math.exp(-dD * dD * 1.35);

  const macro = Math.max(peakA, peakB, peakC, ridgeD);
  const radialFade = Math.max(0, 1 - Math.hypot(e, n) / 12800);
  const edgeMask = radialFade * radialFade * (3 - 2 * radialFade);
  const detail = ridgeFbm(e * 0.00042 + 4.3, n * 0.00042 - 1.7);
  const h = (macro * (0.76 + 0.36 * detail) + 360 * detail) * edgeMask - 190 * (1 - edgeMask);
  return h;
}

function appendBox(
  verts: number[],
  indices: number[],
  cx: number,
  cy: number,
  zBot: number,
  zTop: number,
  wx: number,
  wy: number,
  albedo: readonly [number, number, number]
): void {
  const hx = wx * 0.5;
  const hy = wy * 0.5;
  const x0 = cx - hx;
  const x1 = cx + hx;
  const y0 = cy - hy;
  const y1 = cy + hy;
  const faces: ReadonlyArray<{
    n: readonly [number, number, number];
    pts: ReadonlyArray<readonly [number, number, number]>;
  }> = [
    {
      n: [0, -1, 0],
      pts: [
        [x0, y0, zBot],
        [x1, y0, zBot],
        [x1, y0, zTop],
        [x0, y0, zTop],
      ],
    },
    {
      n: [0, 1, 0],
      pts: [
        [x1, y1, zBot],
        [x0, y1, zBot],
        [x0, y1, zTop],
        [x1, y1, zTop],
      ],
    },
    {
      n: [1, 0, 0],
      pts: [
        [x1, y0, zBot],
        [x1, y1, zBot],
        [x1, y1, zTop],
        [x1, y0, zTop],
      ],
    },
    {
      n: [-1, 0, 0],
      pts: [
        [x0, y1, zBot],
        [x0, y0, zBot],
        [x0, y0, zTop],
        [x0, y1, zTop],
      ],
    },
    {
      n: [0, 0, 1],
      pts: [
        [x0, y0, zTop],
        [x1, y0, zTop],
        [x1, y1, zTop],
        [x0, y1, zTop],
      ],
    },
  ];
  for (const face of faces) {
    const baseIdx = verts.length / 10;
    for (const pt of face.pts) {
      verts.push(pt[0], pt[1], pt[2], face.n[0], face.n[1], face.n[2], albedo[0], albedo[1], albedo[2], 1.0);
    }
    indices.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);
  }
}

function buildAuditMeshData(): { vertices: Float32Array<ArrayBuffer>; indices: Uint32Array<ArrayBuffer> } {
  const grid = 192;
  const spanM = 25600;
  const half = spanM * 0.5;
  const step = spanM / grid;
  const heights = new Float32Array((grid + 1) * (grid + 1));

  for (let iy = 0; iy <= grid; iy++) {
    const n = -half + iy * step;
    for (let ix = 0; ix <= grid; ix++) {
      const e = -half + ix * step;
      heights[iy * (grid + 1) + ix] = mountainElevationM(e, n);
    }
  }

  const verts: number[] = [];
  const indices: number[] = [];
  const stride = grid + 1;

  for (let iy = 0; iy <= grid; iy++) {
    const n = -half + iy * step;
    for (let ix = 0; ix <= grid; ix++) {
      const e = -half + ix * step;
      const h = heights[iy * stride + ix]!;
      const hL = heights[iy * stride + Math.max(0, ix - 1)]!;
      const hR = heights[iy * stride + Math.min(grid, ix + 1)]!;
      const hD = heights[Math.max(0, iy - 1) * stride + ix]!;
      const hU = heights[Math.min(grid, iy + 1) * stride + ix]!;
      const dx = (hR - hL) / (2 * step);
      const dy = (hU - hD) / (2 * step);
      let nx = -dx;
      let ny = -dy;
      let nz = 1.0;
      const nl = Math.hypot(nx, ny, nz);
      nx /= nl;
      ny /= nl;
      nz /= nl;

      // High-contrast alpine coloring: striated charcoal basalt cliffs vs bright glacier snow summits.
      const strata = 0.88 + 0.16 * Math.sin(h * 0.018 + valueNoise2(e * 0.0012, n * 0.0012) * 3.5);
      const snowW = Math.max(0, Math.min(1, (h - 2320) / 520)) * Math.max(0, Math.min(1, (nz - 0.5) / 0.24));
      const forestW =
        Math.max(0, Math.min(1, (1480 - h) / 650)) * Math.max(0, Math.min(1, (nz - 0.6) / 0.22));
      let r = 0.095 * strata;
      let g = 0.104 * strata;
      let b = 0.122 * strata;
      // Blend forest floor
      r = r * (1 - forestW) + 0.105 * forestW;
      g = g * (1 - forestW) + 0.17 * forestW;
      b = b * (1 - forestW) + 0.092 * forestW;
      // Blend bright glacier snow
      r = r * (1 - snowW) + 0.88 * snowW;
      g = g * (1 - snowW) + 0.91 * snowW;
      b = b * (1 - snowW) + 0.96 * snowW;

      verts.push(e, n, h, nx, ny, nz, r, g, b, 0.0);
    }
  }

  for (let iy = 0; iy < grid; iy++) {
    for (let ix = 0; ix < grid; ix++) {
      const i00 = iy * stride + ix;
      const i10 = i00 + 1;
      const i01 = i00 + stride;
      const i11 = i01 + 1;
      indices.push(i00, i10, i11, i00, i11, i01);
    }
  }

  // Reference Architectural Penetration Towers (razor-sharp 90-degree silhouettes slicing the cloud sea):
  // Tower 1: Dark obsidian obelisk tower in left-midground (reaches 3,280 m)
  appendBox(verts, indices, -2150, -1450, 900, 3120, 260, 260, [0.11, 0.14, 0.2]);
  appendBox(verts, indices, -2150, -1450, 3120, 3360, 95, 95, [0.84, 0.86, 0.9]);

  // Tower 2: Stepped alpine observatory tower in center-foreground (reaches 3,060 m, clean centered crown)
  appendBox(verts, indices, -820, -2150, 850, 2720, 240, 210, [0.56, 0.59, 0.64]);
  appendBox(verts, indices, -820, -2150, 2720, 2940, 175, 160, [0.18, 0.21, 0.27]);
  appendBox(verts, indices, -820, -2150, 2940, 3060, 90, 90, [0.82, 0.85, 0.9]);

  // Tower 3: Giant hollow cloud-portal arch frame on right flank (reaches 3,520 m, 420 m inner cloud window!)
  appendBox(verts, indices, 680, -1350, 950, 3520, 210, 210, [0.13, 0.15, 0.19]);
  appendBox(verts, indices, 1320, -1350, 950, 3520, 210, 210, [0.13, 0.15, 0.19]);
  appendBox(verts, indices, 1000, -1350, 3260, 3520, 860, 230, [0.78, 0.8, 0.84]);

  const vertices = new Float32Array(new ArrayBuffer(verts.length * 4));
  vertices.set(verts);
  const idx = new Uint32Array(new ArrayBuffer(indices.length * 4));
  idx.set(indices);
  return { vertices, indices: idx };
}

/** Exact auto-EV100 exposure scale matching CloudFrameStatePacker so scene & cloud HDR brightness align 1:1. */
export function computeAuditExposureScale(
  camera: UnifiedCloudFrameCamera,
  light: UnifiedCloudFrameLight,
  settings: UnifiedCloudSettings
): number {
  const sunDotUp =
    camera.unitUp[0] * light.sunDirectionMapped[0] +
    camera.unitUp[1] * light.sunDirectionMapped[1] +
    camera.unitUp[2] * light.sunDirectionMapped[2];
  const sunElevDeg = (Math.asin(Math.max(-1, Math.min(1, sunDotUp))) * 180) / Math.PI;
  const exposureSunElevDeg = light.sunLux > 0 ? sunElevDeg : -35.0;
  let ev100 = settings.exposureEV100;
  if (settings.exposureMode === 'auto') {
    const moonDotUp =
      camera.unitUp[0] * light.moonDirectionMapped[0] +
      camera.unitUp[1] * light.moonDirectionMapped[1] +
      camera.unitUp[2] * light.moonDirectionMapped[2];
    const moonElevDeg = (Math.asin(Math.max(-1, Math.min(1, moonDotUp))) * 180) / Math.PI;
    const baseMoonLux = light.moonLux;
    const lowMoonBoost =
      baseMoonLux > 0
        ? 1.35 *
          Math.max(0, Math.min(1, (18.0 - moonElevDeg) / 14.0)) *
          Math.max(0, Math.min(1, (moonElevDeg + 2.0) / 4.0))
        : 0.0;
    const nightEv = Math.log2(Math.max(0.015, baseMoonLux) / 0.2134) - 2.05 - lowMoonBoost;
    const anchors: readonly (readonly [number, number])[] = [
      [-12.0, nightEv],
      [-6.0, Math.max(nightEv + 1.5, 2.2)],
      [-2.0, 7.6],
      [1.2, 11.65],
      [6.0, 12.6],
      [18.0, 13.35],
      [45.0, 13.75],
      [90.0, 13.95],
    ];
    if (exposureSunElevDeg <= anchors[0]![0]) {
      ev100 = anchors[0]![1];
    } else if (exposureSunElevDeg >= anchors[anchors.length - 1]![0]) {
      ev100 = anchors[anchors.length - 1]![1];
    } else {
      for (let i = 0; i < anchors.length - 1; i++) {
        const [e0, v0] = anchors[i]!;
        const [e1, v1] = anchors[i + 1]!;
        if (exposureSunElevDeg >= e0 && exposureSunElevDeg <= e1) {
          const u = (exposureSunElevDeg - e0) / (e1 - e0);
          const s = u * u * (3.0 - 2.0 * u);
          ev100 = v0 + (v1 - v0) * s;
          break;
        }
      }
    }
  }
  return 1.0 / (1.2 * Math.pow(2.0, ev100));
}

/**
 * Renders a real Reverse-Z `depth32float` + `rgba32float` HDR backdrop containing a procedural
 * 3D Alpine ridge + sharp architectural towers penetrating the cloud layer, then hands off
 * directly to `UnifiedCloudRenderer.encodeSceneClouds(...)` and tonemaps to swapchain.
 */
export class AuditSceneGeometryRenderer {
  private readonly _uniformBuf: GPUBuffer;
  private readonly _presentUniformBuf: GPUBuffer;
  private readonly _vertexBuf: GPUBuffer;
  private readonly _indexBuf: GPUBuffer;
  private readonly _indexCount: number;
  private readonly _skyPipeline: GPURenderPipeline;
  private readonly _meshPipeline: GPURenderPipeline;
  private readonly _presentPipeline: GPURenderPipeline;
  private readonly _sceneLayout: GPUBindGroupLayout;
  private readonly _earthSampler: GPUSampler;
  private _earthMapTex: GPUTexture;
  private _sceneBindGroup: GPUBindGroup;
  private readonly _presentLayout: GPUBindGroupLayout;

  private readonly _anchorEcef: Cartesian3;
  private readonly _anchorEast: readonly [number, number, number];
  private readonly _anchorNorth: readonly [number, number, number];
  private readonly _anchorUp: readonly [number, number, number];

  private readonly _uniformScratch = new Float32Array(AUDIT_SCENE_UNIFORM_BYTES / 4);
  private readonly _presentScratch = new Float32Array(4);

  private _width = 0;
  private _height = 0;
  private _sourceColorTex: GPUTexture | undefined;
  private _sourceColorView: GPUTextureView | undefined;
  private _targetHdrTex: GPUTexture | undefined;
  private _targetHdrView: GPUTextureView | undefined;
  private _depthTex: GPUTexture | undefined;
  private _depthView: GPUTextureView | undefined;
  private _presentBindGroup: GPUBindGroup | undefined;

  constructor(
    private readonly _device: GPUDevice,
    presentationFormat: GPUTextureFormat
  ) {
    const lon = (AUDIT_MOUNTAIN_ANCHOR.longitude * Math.PI) / 180;
    const lat = (AUDIT_MOUNTAIN_ANCHOR.latitude * Math.PI) / 180;
    this._anchorEcef = Cartesian3.fromRadians(lon, lat, 0, Ellipsoid.WGS84, new Cartesian3());
    const sinLon = Math.sin(lon);
    const cosLon = Math.cos(lon);
    const sinLat = Math.sin(lat);
    const cosLat = Math.cos(lat);
    this._anchorEast = [-sinLon, cosLon, 0];
    this._anchorNorth = [-sinLat * cosLon, -sinLat * sinLon, cosLat];
    this._anchorUp = [cosLat * cosLon, cosLat * sinLon, sinLat];

    const mesh = buildAuditMeshData();
    this._indexCount = mesh.indices.length;

    this._uniformBuf = _device.createBuffer({
      label: 'auditSceneUniforms',
      size: AUDIT_SCENE_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._presentUniformBuf = _device.createBuffer({
      label: 'auditPresentUniforms',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._vertexBuf = _device.createBuffer({
      label: 'auditMountainVertices',
      size: mesh.vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    _device.queue.writeBuffer(this._vertexBuf, 0, mesh.vertices);
    this._indexBuf = _device.createBuffer({
      label: 'auditMountainIndices',
      size: mesh.indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    _device.queue.writeBuffer(this._indexBuf, 0, mesh.indices);

    this._earthSampler = _device.createSampler({
      label: 'auditEarthSampler',
      addressModeU: 'repeat',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
    });
    this._earthMapTex = _device.createTexture({
      label: 'auditEarthFallback1x1',
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    _device.queue.writeTexture(
      { texture: this._earthMapTex },
      new Uint8Array([12, 36, 76, 255]),
      { bytesPerRow: 4 },
      [1, 1]
    );

    this._sceneLayout = _device.createBindGroupLayout({
      label: 'auditSceneLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: AUDIT_SCENE_UNIFORM_BYTES },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
      ],
    });
    this._sceneBindGroup = this._createSceneBindGroup();

    const skyMod = _device.createShaderModule({ label: 'auditSkyOcean', code: AUDIT_SKY_OCEAN_WGSL });
    this._skyPipeline = _device.createRenderPipeline({
      label: 'auditSkyOceanPipeline',
      layout: _device.createPipelineLayout({ bindGroupLayouts: [this._sceneLayout] }),
      vertex: { module: skyMod, entryPoint: 'vsFullscreen' },
      fragment: { module: skyMod, entryPoint: 'fsSkyOcean', targets: [{ format: 'rgba32float' }] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
      primitive: { topology: 'triangle-list' },
    });

    const meshMod = _device.createShaderModule({ label: 'auditMountainMesh', code: AUDIT_MOUNTAIN_WGSL });
    this._meshPipeline = _device.createRenderPipeline({
      label: 'auditMountainMeshPipeline',
      layout: _device.createPipelineLayout({ bindGroupLayouts: [this._sceneLayout] }),
      vertex: {
        module: meshMod,
        entryPoint: 'vsMountain',
        buffers: [
          {
            arrayStride: 40,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              { shaderLocation: 1, offset: 12, format: 'float32x3' },
              { shaderLocation: 2, offset: 24, format: 'float32x3' },
              { shaderLocation: 3, offset: 36, format: 'float32' },
            ],
          },
        ],
      },
      fragment: { module: meshMod, entryPoint: 'fsMountain', targets: [{ format: 'rgba32float' }] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
      primitive: { topology: 'triangle-list', cullMode: 'back' },
    });

    this._presentLayout = _device.createBindGroupLayout({
      label: 'auditPresentLayout',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: 16 } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      ],
    });
    const presentMod = _device.createShaderModule({ label: 'auditPresent', code: AUDIT_PRESENT_WGSL });
    this._presentPipeline = _device.createRenderPipeline({
      label: 'auditPresentPipeline',
      layout: _device.createPipelineLayout({ bindGroupLayouts: [this._presentLayout] }),
      vertex: { module: presentMod, entryPoint: 'vsPresent' },
      fragment: { module: presentMod, entryPoint: 'fsPresent', targets: [{ format: presentationFormat }] },
      primitive: { topology: 'triangle-list' },
    });
  }

  private _createSceneBindGroup(): GPUBindGroup {
    return this._device.createBindGroup({
      layout: this._sceneLayout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuf } },
        { binding: 1, resource: this._earthMapTex.createView() },
        { binding: 2, resource: this._earthSampler },
      ],
    });
  }

  /** Upload the real Esri 4K World_Imagery Earth basemap so Reverse-Z Scene renders the real globe at all altitudes. */
  setEarthBaseMap(bitmap: ImageBitmap | undefined): void {
    if (!bitmap || bitmap.width < 4 || bitmap.height < 4) {
      return;
    }
    const prevTex = this._earthMapTex;
    const tex = this._device.createTexture({
      label: 'auditEarthBaseMap4k',
      size: [bitmap.width, bitmap.height],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this._device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: tex }, [
      bitmap.width,
      bitmap.height,
    ]);
    this._earthMapTex = tex;
    this._sceneBindGroup = this._createSceneBindGroup();
    prevTex.destroy();
  }

  private _ensureSize(width: number, height: number): void {
    if (this._width === width && this._height === height && this._sourceColorView && this._depthView) {
      return;
    }
    this._sourceColorTex?.destroy();
    this._targetHdrTex?.destroy();
    this._depthTex?.destroy();
    this._width = width;
    this._height = height;

    this._sourceColorTex = this._device.createTexture({
      label: 'auditSceneSourceHdr',
      size: [width, height],
      format: 'rgba32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._sourceColorView = this._sourceColorTex.createView();

    this._targetHdrTex = this._device.createTexture({
      label: 'auditSceneTargetHdr',
      size: [width, height],
      format: 'rgba32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._targetHdrView = this._targetHdrTex.createView();

    this._depthTex = this._device.createTexture({
      label: 'auditSceneDepth32F',
      size: [width, height],
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._depthView = this._depthTex.createView();

    this._presentBindGroup = this._device.createBindGroup({
      layout: this._presentLayout,
      entries: [
        { binding: 0, resource: { buffer: this._presentUniformBuf } },
        { binding: 1, resource: this._targetHdrView },
      ],
    });
  }

  /** Encode sky/ocean + Reverse-Z 3D mountain/tower geometry, returning HDR & depth views for `encodeSceneClouds`. */
  encodeBackdropAndGeometry(
    encoder: GPUCommandEncoder,
    width: number,
    height: number,
    camera: UnifiedCloudFrameCamera,
    cameraEcef: Cartesian3,
    light: UnifiedCloudFrameLight,
    viewMode: UnifiedCloudAuditViewMode,
    groundCloudShadowEnabled: boolean,
    bottomRadiusMetres: number = 6360000.0
  ): {
    readonly sourceColorView: GPUTextureView;
    readonly targetHdrView: GPUTextureView;
    readonly depthView: GPUTextureView;
  } {
    this._ensureSize(width, height);

    const u = this._uniformScratch;
    for (let i = 0; i < 16; i++) {
      u[i] = camera.inverseProjection[i]!;
      u[16 + i] = camera.inverseViewRotation[i]!;
      u[32 + i] = camera.projection[i]!;
    }

    // Exact Float64 anchor-relative camera transform -> Eye Coordinates (EC) eliminates 6,378 km FP32 jitter!
    const dx = this._anchorEcef.x - cameraEcef.x;
    const dy = this._anchorEcef.y - cameraEcef.y;
    const dz = this._anchorEcef.z - cameraEcef.z;
    const vr = camera.viewRotation;
    const mulVR = (x: number, y: number, z: number): [number, number, number] => [
      vr[0]! * x + vr[4]! * y + vr[8]! * z,
      vr[1]! * x + vr[5]! * y + vr[9]! * z,
      vr[2]! * x + vr[6]! * y + vr[10]! * z,
    ];
    const origEC = mulVR(dx, dy, dz);
    const eastEC = mulVR(this._anchorEast[0], this._anchorEast[1], this._anchorEast[2]);
    const northEC = mulVR(this._anchorNorth[0], this._anchorNorth[1], this._anchorNorth[2]);
    const upEC = mulVR(this._anchorUp[0], this._anchorUp[1], this._anchorUp[2]);

    u[48] = origEC[0];
    u[49] = origEC[1];
    u[50] = origEC[2];
    u[51] = 1.0;
    u[52] = eastEC[0];
    u[53] = eastEC[1];
    u[54] = eastEC[2];
    u[55] = 0.0;
    u[56] = northEC[0];
    u[57] = northEC[1];
    u[58] = northEC[2];
    u[59] = 0.0;
    u[60] = upEC[0];
    u[61] = upEC[1];
    u[62] = upEC[2];
    u[63] = 0.0;

    u[64] = camera.unitUp[0];
    u[65] = camera.unitUp[1];
    u[66] = camera.unitUp[2];
    u[67] = camera.heightMetres;
    u[68] = light.sunDirectionMapped[0];
    u[69] = light.sunDirectionMapped[1];
    u[70] = light.sunDirectionMapped[2];
    u[71] = light.sunLux;
    u[72] = light.moonDirectionMapped[0];
    u[73] = light.moonDirectionMapped[1];
    u[74] = light.moonDirectionMapped[2];
    u[75] = light.moonLux;
    const modeCode =
      viewMode === 'cloudOnly' ? 1 : viewMode === 'historyRejection' ? 2 : viewMode === 'stepCost' ? 3 : 0;
    u[76] = width;
    u[77] = height;
    u[78] = modeCode;
    u[79] = groundCloudShadowEnabled ? 0.0 : 1.0;
    u[80] = camera.mapScale[0];
    u[81] = camera.mapScale[1];
    u[82] = camera.mapScale[2];
    u[83] = bottomRadiusMetres;

    this._device.queue.writeBuffer(this._uniformBuf, 0, u);
    const pass = encoder.beginRenderPass({
      label: 'auditBackdropAndMountainPass',
      colorAttachments: [
        { view: this._sourceColorView!, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
      ],
      depthStencilAttachment: {
        view: this._depthView!,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
        depthClearValue: 0.0,
      },
    });
    pass.setBindGroup(0, this._sceneBindGroup);
    pass.setPipeline(this._skyPipeline);
    pass.draw(3);
    if (camera.heightMetres < 45000) {
      pass.setPipeline(this._meshPipeline);
      pass.setVertexBuffer(0, this._vertexBuf);
      pass.setIndexBuffer(this._indexBuf, 'uint32');
      pass.drawIndexed(this._indexCount);
    }
    pass.end();

    this._presentScratch[0] = modeCode;
    this._presentScratch[1] = groundCloudShadowEnabled ? 0 : 1;
    this._presentScratch[2] = width;
    this._presentScratch[3] = height;
    this._device.queue.writeBuffer(this._presentUniformBuf, 0, this._presentScratch);

    return {
      sourceColorView: this._sourceColorView!,
      targetHdrView: this._targetHdrView!,
      depthView: this._depthView!,
    };
  }

  /** Tonemap the final cloud-composited HDR target onto the swapchain canvas. */
  encodePresent(encoder: GPUCommandEncoder, presentationView: GPUTextureView): void {
    const pass = encoder.beginRenderPass({
      label: 'auditScenePresentPass',
      colorAttachments: [
        { view: presentationView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
      ],
    });
    pass.setPipeline(this._presentPipeline);
    pass.setBindGroup(0, this._presentBindGroup!);
    pass.draw(3);
    pass.end();
  }

  destroy(): void {
    this._sourceColorTex?.destroy();
    this._targetHdrTex?.destroy();
    this._depthTex?.destroy();
    this._earthMapTex.destroy();
    this._uniformBuf.destroy();
    this._presentUniformBuf.destroy();
    this._vertexBuf.destroy();
    this._indexBuf.destroy();
    this._sourceColorTex = undefined;
    this._targetHdrTex = undefined;
    this._depthTex = undefined;
  }
}
