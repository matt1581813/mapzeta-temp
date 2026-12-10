const CLOUD_REGIONAL_SEA_ENABLED: bool = false;
const CLOUD_REGIONAL_SEA_SHADOW_ONLY: bool = false;
const CLOUD_REGIONAL_SEA_DEDICATED_CIRRUS: bool = true;

struct CloudRegionalSeaParameters {
  seaInfo: vec4f, // ABI row 0: active, global coupling, density, view extinction
  controls: vec4f,
  shell: vec4f,
  eastBasis: vec4f,
  northBasis: vec4f,
  upBasis: vec4f,
  latPhase: vec4f,
  detailPhase: vec4f,
  sunLocal: vec4f,
  drift: vec4f,
}
@group(1) @binding(5) var<uniform> cloudRegionalSea: CloudRegionalSeaParameters;

// Regional view substitutes slots 2/3 and, in the dedicated-cirrus variant, 17.
// The shadow variant reaches only modeling (remapped from 2 to 18) and sampler 19.
@group(2) @binding(2) var cloudSeaModeling: texture_3d<f32>;
@group(2) @binding(3) var cloudSeaDetail: texture_3d<f32>;
@group(2) @binding(17) var cloudSeaCirrus: texture_2d<f32>;
@group(2) @binding(18) var cloudSeaLighting: texture_3d<f32>;
@group(2) @binding(19) var cloudSeaSampler: sampler;

struct CloudRegionalSeaCoords {
  uvw: vec3f,
  detailUvw: vec3f,
}

fn cloudHasRegionalSea() -> bool {
  return CLOUD_REGIONAL_SEA_ENABLED && cloudRegionalSea.seaInfo.x > 0.5;
}

fn cloudRegionalSeaFade(low: f32, high: f32, value: f32) -> f32 {
  let x = saturate((value - low) / (high - low));
  return 1.0 - x*x*x*(x*(6.0*x - 15.0) + 10.0);
}

fn cloudRegionalSeaWeight(observerHeight: f32, rayDistance: f32, normalZ: f32) -> f32 {
  if (!cloudHasRegionalSea()) { return 0.0; }
  return cloudRegionalSeaFade(10000.0, 22000.0, observerHeight)
    * cloudRegionalSeaFade(55000.0, 95000.0, rayDistance)
    * cloudRegionalSeaFade(0.961, 0.988, abs(normalZ));
}

fn cloudRegionalSeaCoversHeight(height: f32) -> bool {
  let h = (height - cloudRegionalSea.shell.x) * cloudRegionalSea.shell.y;
  return cloudHasRegionalSea() && h >= 0.0 && h <= 1.0;
}

// Relative angles retain the sub-tile displacement even where a globe-sized f32 loses metres.
fn cloudRegionalSeaAngularDelta(relPos: vec3f, height: f32, observerRadius: f32, planetRadius: f32) -> vec2f {
  let r = planetRadius + height;
  let xE = dot(relPos, cloudRegionalSea.eastBasis.xyz) / r;
  let yN = dot(relPos, cloudRegionalSea.northBasis.xyz) / r;
  let dU = dot(relPos, cloudRegionalSea.upBasis.xyz);
  let zU = clamp((observerRadius + dU) / r, -1.0, 1.0);
  let cosLat = cloudRegionalSea.upBasis.w;
  let sinLat = cloudRegionalSea.latPhase.x;
  let oneMinusZU = (xE*xE + yN*yN) / max(1.0 + zU, 1e-4);
  let dSinPhi = yN*cosLat - oneMinusZU*sinLat;
  let c0 = max(cloudRegionalSea.latPhase.y - dSinPhi*sinLat, 1e-4);
  let x = clamp(dSinPhi / c0, -0.9999, 0.9999);
  let dYMerc = select(0.5*log((1.0+x)/(1.0-x)), x*(1.0+x*x*(0.33333334+0.2*x*x)), abs(x)<0.05);
  let dLon = atan2(xE, cosLat*zU - sinLat*yN);
  return vec2f(dLon, dYMerc);
}

fn cloudRegionalSeaCoords(relPos: vec3f, height: f32, observerRadius: f32, planetRadius: f32) -> CloudRegionalSeaCoords {
  let angles = cloudRegionalSeaAngularDelta(relPos, height, observerRadius, planetRadius);
  let tiles = angles * (cloudRegionalSea.eastBasis.w / (2.0 * ATM_PI));
  let altitude = height - cloudRegionalSea.shell.x;
  let uv = fract(cloudRegionalSea.latPhase.zw + tiles + cloudRegionalSea.drift.xy);
  let detailUv = cloudRegionalSea.detailPhase.xy + tiles * cloudRegionalSea.northBasis.w + cloudRegionalSea.drift.zw;
  return CloudRegionalSeaCoords(vec3f(uv, altitude*cloudRegionalSea.shell.y), vec3f(detailUv, altitude/512.0));
}

// Fast polynomial differential Mercator for ray points within 95 km (no atan2, no log, no per-step dots).
fn cloudRegionalSeaFastCoords(dE: f32, dN: f32, dU: f32, height: f32, observerRadius: f32, planetRadius: f32) -> CloudRegionalSeaCoords {
  let invR = 1.0 / (planetRadius + height);
  let xE = dE * invR;
  let yN = dN * invR;
  let zU = clamp((observerRadius + dU) * invR, -1.0, 1.0);
  let cosLat = cloudRegionalSea.upBasis.w;
  let sinLat = cloudRegionalSea.latPhase.x;
  let oneMinusZU = (xE * xE + yN * yN) / max(1.0 + zU, 1e-4);
  let dSinPhi = yN * cosLat - oneMinusZU * sinLat;
  let c0 = max(cloudRegionalSea.latPhase.y - dSinPhi * sinLat, 1e-4);
  let x = clamp(dSinPhi / c0, -0.35, 0.35);
  let x2 = x * x;
  let dYMerc = x * (1.0 + x2 * (0.33333334 + 0.2 * x2));
  let tLon = clamp(xE / max(cosLat * zU - sinLat * yN, 1e-4), -0.35, 0.35);
  let t2 = tLon * tLon;
  let dLon = tLon * (1.0 - t2 * (0.33333334 - 0.2 * t2));
  let tiles = vec2f(dLon, dYMerc) * (cloudRegionalSea.eastBasis.w / (2.0 * ATM_PI));
  let altitude = height - cloudRegionalSea.shell.x;
  let uv = fract(cloudRegionalSea.latPhase.zw + tiles + cloudRegionalSea.drift.xy);
  let detailUv = cloudRegionalSea.detailPhase.xy + tiles * cloudRegionalSea.northBasis.w + cloudRegionalSea.drift.zw;
  return CloudRegionalSeaCoords(vec3f(uv, altitude * cloudRegionalSea.shell.y), vec3f(detailUv, altitude / 512.0));
}

fn cloudRegionalSeaDecodeSdf(encodedA: f32) -> f32 {
  return (cloudRegionalSea.shell.z + encodedA * cloudRegionalSea.shell.w) * cloudRegionalSea.upBasis.w;
}

fn cloudRegionalSeaDetailDensity(modelRgb: vec3f, noiseSample: vec4f, distanceMetres: f32) -> f32 {
  let core = modelRgb.r;
  let edge = mix(noiseSample.g, noiseSample.r, core);
  let bottom = noiseSample.a * 0.42 + 0.05;
  let top = noiseSample.b * 0.54;
  let band = mix(bottom, top, pow(clamp(core, 1e-5, 1.0), 0.08));
  let vertical = mix(edge, band, modelRgb.g);

  // DXIL _label53. Blend the folded near profile back to the far profile at 150 m.
  let nearK = saturate((distanceMetres - 50.0) * 0.01);
  var threshold = vertical;
  if (distanceMetres < 150.0) {
    let foldA = abs(abs(noiseSample.a * 2.0 - 1.0) * 2.0 - 1.0);
    let foldG = abs(abs(noiseSample.g * 2.0 - 1.0) * 2.0 - 1.0);
    let sqG = foldG * foldG;
    let valley = 1.0 - sqG * sqG;
    let nearBand = saturate(mix(valley, foldA * foldA, modelRgb.g));
    threshold = mix(nearBand, vertical, 0.9 + 0.1 * nearK);
  }

  // DXIL _label54 uses modeling B for optical mass. Crisp S-curve sharpens cauliflower puffs cleanly.
  let rawCoverage = saturate((core - threshold) / max(1.0 - threshold, 1e-5));
  let coverage = smoothstep(0.0, 0.78, rawCoverage);
  let bSat = saturate(modelRgb.b);
  let bSq = bSat * bSat;
  let b4 = bSq * bSq;
  let mass = b4 * coverage;
  if (mass <= 1e-10) {
    return 0.0;
  }
  let exponent = 0.42 + 0.28 * max(1e-10, b4);
  var shaped = pow(mass, exponent);

  // DXIL _label55.._label56. Soften the near profile and fade between 10 and 120 m.
  if (distanceMetres < 150.0) {
    shaped = pow(max(shaped, 1e-10), 0.5 + 0.5 * nearK) * (0.666 + 0.334 * nearK);
  }
  let nearFade = 0.25 + 0.75 * saturate((distanceMetres - 10.0) / 110.0);
  return nearFade * shaped;
}

fn cloudRegionalSeaMacroDensity(modelRgb: vec3f) -> f32 {
  let b = clamp(modelRgb.b, 0.0, 1.0);
  let b2 = b * b;
  let b4 = b2 * b2;
  let mass = b4 * max(modelRgb.r, 0.0);
  if (mass <= 1e-10) {
    return 0.0;
  }
  return pow(mass, 0.3 + 0.3 * b4);
}

fn cloudRegionalSeaModulateModel(modelRgb: vec3f, globalColumn: vec4f) -> vec4f {
  // Preserve plump cumulus silhouettes along frontal edges while keeping clear ocean completely empty.
  let g = max(globalColumn.x, globalColumn.y);
  let presence = smoothstep(0.003, 0.04, g);
  let richness = smoothstep(0.012, 0.24, g);
  let cover = mix(1.0, richness, cloudRegionalSea.seaInfo.y);
  let presenceMask = mix(1.0, presence, cloudRegionalSea.seaInfo.y);
  let cut = 0.22 * (1.0 - cover);
  let modCore = saturate((modelRgb.r - cut) / max(1.0 - cut, 1e-4)) * select(0.0, 1.0, presenceMask > 0.0);
  let densityMask = presenceMask * mix(0.74, 1.0, cover);
  return vec4f(modCore, modelRgb.gb, densityMask);
}

fn cloudRegionalSeaHgIso(cosine: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cosine, 1e-4);
  return (1.0 - g2) / (denom * sqrt(denom));
}

fn cloudRegionalSeaPhase(cosine: f32, broadLobe: f32) -> f32 {
  let phase = broadLobe * cloudRegionalSeaHgIso(cosine, 0.20) + 0.21 * cloudRegionalSeaHgIso(cosine, 0.90);
  // Limit the unresolved forward peak while retaining its soft solar shoulder.
  let excess = max(phase - 4.0, 0.0);
  return min(phase, 4.0) + 2.0 * excess / (2.0 + excess);
}

fn cloudRegionalSeaSunScatter(
  sunDepth: vec2f, macroRB: f32, density: f32, surfaceProx: f32,
  phase: f32, powderForward: f32, subsurfaceForward: f32
) -> f32 {
  let beer = exp(-sunDepth.x);
  let finePowder = 1.0 - beer * beer;
  let coarsePowder = 1.0 - exp(-0.05 * sunDepth.y);
  let powder = mix(coarsePowder, finePowder, sqrt(coarsePowder));
  let direct = beer * sqrt(beer) * mix(powder, 1.0, powderForward) * phase;

  // Use the coarse solar path for diffused light so the fine shadow taps cannot ring the cloud skin.
  let extinction = mix(0.25, 0.05 + 0.20 * surfaceProx, subsurfaceForward);
  let detailProfile = sqrt(sqrt(macroRB)) * max(density - macroRB, 0.0);
  let profile = 2.0 * macroRB + detailProfile;
  let skin = surfaceProx * surfaceProx;
  let escape = mix(0.40 + 0.60 * subsurfaceForward, 1.0, surfaceProx);
  // Sparse vapour supports fewer repeated solar scattering events than a dense bank.
  let multipleScatter = mix(0.35, 1.0, smoothstep(0.025, 0.23, macroRB));
  let subsurface = exp(-1.65 * extinction * sunDepth.y) * profile * escape * multipleScatter
    + 0.016 * skin;
  return direct + 0.92 * subsurface;
}

fn cloudRegionalSeaMicroShadowDensity(uvw: vec3f, noiseUVW: vec3f, distanceMetres: f32, lod: f32, globalColumn: vec4f) -> vec2f {
  if (uvw.z < 0.0 || uvw.z > 1.0) { return vec2f(0.0); }
  let raw = textureSampleLevel(cloudSeaModeling, cloudSeaSampler, uvw, 0.0).rgb;
  let model = cloudRegionalSeaModulateModel(raw, globalColumn);
  if (model.r <= 1e-4 || model.b <= 0.0032) { return vec2f(0.0); }
  // The detail volume repeats on all three axes. Modeling uses a clamped W sampler.
  let noise = textureSampleLevel(cloudSeaDetail, cloudLinear, noiseUVW, lod);
  return model.a * vec2f(cloudRegionalSeaDetailDensity(model.rgb, noise, distanceMetres), cloudRegionalSeaMacroDensity(model.rgb));
}

fn cloudRegionalSeaSampleDetail(detailUvw: vec3f, detailLod: f32, distanceMetres: f32) -> vec4f {
  let primary = textureSampleLevel(cloudSeaDetail, cloudLinear, detailUvw, detailLod);
  if (distanceMetres < 1600.0) {
    let fineWeight = 0.34 * (1.0 - smoothstep(650.0, 1600.0, distanceMetres));
    let fine = textureSampleLevel(
      cloudSeaDetail, cloudLinear, detailUvw * 2.4 + vec3f(0.37, 0.71, 0.19), max(0.0, detailLod - 0.35)
    );
    return mix(primary, fine, fineWeight);
  }
  return primary;
}

fn cloudRegionalSeaNearSunDepth(
  uvw: vec3f, cloudUVW: vec3f, sunStep: vec3f, sunNoiseStep: vec3f,
  distance: f32, lod: f32, jitter: f32, fidelity: f32, globalColumn: vec4f
) -> vec2f {
  // Compact 1-2 tap close-up sun probe keeps crisp backlit rims while staying well under 4 ms.
  let count = select(1u, 2u, fidelity > 0.25);
  let stride = select(16.0, 8.0, count == 2u);
  var sum = vec2f(0.0);
  var totalWeight = 0.0;
  for (var s = 0u; s < 2u; s++) {
    if (s >= count) { break; }
    let offset = stride * (f32(s) + fract(jitter + f32(s) * 0.43));
    let tap = cloudRegionalSeaMicroShadowDensity(
      uvw + offset * sunStep, cloudUVW + offset * sunNoiseStep, distance, lod, globalColumn
    );
    let w = select(1.0, smoothstep(0.25, 0.65, fidelity), s == 1u);
    sum += tap * w;
    totalWeight += w;
  }
  return (16.0 / max(totalWeight, 1.0)) * sum;
}

// Fast 1-tap directional cauliflower relief for mid-range views (1.6-8.5 km): reuses current model
// and samples only 1 cached detail tap along the sun vector so sunlit crests & valleys pop at minimal cost.
fn cloudRegionalSeaMidSunDepth(
  model: vec4f, cloudUVW: vec3f, sunNoiseStep: vec3f, distance: f32, lod: f32
) -> vec2f {
  let offset = mix(34.0, 62.0, smoothstep(1600.0, 8000.0, distance));
  let sunNoise = textureSampleLevel(cloudSeaDetail, cloudLinear, cloudUVW + offset * sunNoiseStep, lod + 0.15);
  let d = model.a * cloudRegionalSeaDetailDensity(model.rgb, sunNoise, distance);
  let m = model.a * cloudRegionalSeaMacroDensity(model.rgb);
  return vec2f(d, m) * (offset * 0.92);
}

// Returns optical depth integrated through the [7500, 8000] m cirrus slab.
fn cloudRegionalSeaCirrusDensity(relPos: vec3f, height: f32, observerRadius: f32, planetRadius: f32, rayDistance: f32, spanMetres: f32) -> f32 {
  if (!cloudHasRegionalSea() || cloudRegionalSea.controls.y < 0.5 || height < 7500.0 || height > 8000.0) {
    return 0.0;
  }
  let delta = cloudRegionalSeaAngularDelta(relPos, height, observerRadius, planetRadius);
  let lon = atan2(-cloudRegionalSea.eastBasis.x, cloudRegionalSea.eastBasis.y) + delta.x;
  let merc = atanh(cloudRegionalSea.latPhase.x) + delta.y;
  let tileCount = cloudRegionalSea.eastBasis.w;
  let turns = lon / (2.0 * ATM_PI);
  let drift = cloudCyclones.motion.w * vec2f(0.87, 0.44) / cloudRegionalSea.sunLocal.w;
  let baseUv = 0.5 * (vec2f(turns, merc/(2.0*ATM_PI))*tileCount + drift);
  // Close the rotated two-tile streak field around the globe, accumulating the fractional
  // cycle correction only near the dateline. Local UVs remain continuous across macro tiles.
  let lonCycles = 0.36 * tileCount;
  let seamPhase = (round(lonCycles)-lonCycles) * (floor(turns+0.5) +
    sign(fract(turns+0.5)-0.5)*0.5*smoothstep(0.45, 0.5, abs(fract(turns+0.5)-0.5)));
  let streakUv = vec2f(baseUv.x*0.72 + baseUv.y*0.24 + seamPhase, -baseUv.y*1.55);
  var weather: f32;
  if (CLOUD_REGIONAL_SEA_DEDICATED_CIRRUS) {
    weather = textureSampleLevel(cloudSeaCirrus, cloudSeaSampler, streakUv, 0.0).r;
  } else {
    weather = textureSampleLevel(cloudHighAltDetail, cloudSeaSampler, streakUv, 0.0).g;
  }
  let h = 0.5;
  let shapeFactor = 1.0 - 0.4*(1.0-pow(2.0*pow(h,0.35)-1.0,2.0));
  let wisps = pow(saturate((mix(weather,1.0,0.5)-shapeFactor)/0.5), 1.75);
  return 0.00032 * wisps * min(1800.0, spanMetres) * cloudRegionalSea.seaInfo.z
    * (1.0 - smoothstep(42000.0, 92000.0, rayDistance));
}

// Weighted extinction per mapped metre. Only the modeling view and regional sampler are reachable here.
fn cloudRegionalSeaBsmExtinction(position: CloudPosition, point: CloudWorldPoint, column: vec4f) -> f32 {
  if (!cloudRegionalSeaCoversHeight(point.height)) { return 0.0; }
  let rows = cloudCoordinates.rows;
  let observer = cloudPositionFromEcef(rows[1].xyz, rows[2].xyz);
  let rel = cloudRelativeHighLow(position.high, position.low, observer.high, observer.low);
  let weight = cloudRegionalSeaWeight(rows[1].w, length(rel), point.normal.z);
  if (weight <= 0.0) { return 0.0; }
  let coords = cloudRegionalSeaCoords(rel, point.height, rows[2].w, rows[0].w);
  let sample = textureSampleLevel(cloudSeaModeling, cloudSeaSampler, coords.uvw, 0.0);
  let model = cloudRegionalSeaModulateModel(sample.rgb, column);
  return weight * model.a * cloudRegionalSeaMacroDensity(model.rgb) * cloudRegionalSea.seaInfo.z * cloudRegionalSea.seaInfo.w;
}
