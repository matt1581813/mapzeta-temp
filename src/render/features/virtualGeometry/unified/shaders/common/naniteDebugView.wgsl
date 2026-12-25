// Shared UE5-style Nanite geometry debug visualization and analytic anti-aliased triangle wireframe overlay.
// Consumes packed metadata in ClusterRecord.packedBankCounts bits 21..24 (lodLevel 0..15) and bits 25..31 (pageIndex 0..127),
// plus VisResolveFrame.viewport.w bits 8..10 (visMode: 0=lit, 1=clusters, 2=triangles, 3=lod, 4=pages) and bit 11 (wireframe).

fn naniteDebugHashU32(seedIn: u32) -> u32 {
  var h = seedIn;
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}

fn naniteDebugHsvToRgb(hue: f32, sat: f32, val: f32) -> vec3f {
  let k = vec3f(1.0, 2.0 / 3.0, 1.0 / 3.0);
  let p = abs(fract(vec3f(hue) + k) * 6.0 - vec3f(3.0));
  return val * mix(vec3f(1.0), clamp(p - vec3f(1.0), vec3f(0.0), vec3f(1.0)), sat);
}

fn naniteDebugHashColor(seedIn: u32, minSat: f32, minVal: f32) -> vec3f {
  let h0 = naniteDebugHashU32(seedIn);
  let h1 = naniteDebugHashU32(h0 ^ 0x9e3779b9u);
  let hue = f32(h0 & 0xffffu) / 65536.0;
  let sat = mix(minSat, 0.92, f32((h0 >> 16u) & 0xffu) / 255.0);
  let val = mix(minVal, 0.94, f32(h1 & 0xffu) / 255.0);
  // Convert perceptual sRGB debug hue to linear space so HDR tonemapping keeps colors crisp.
  let srgb = naniteDebugHsvToRgb(hue, sat, val);
  return pow(max(srgb, vec3f(0.001)), vec3f(2.2));
}

fn naniteDebugLodColor(lodLvl: u32) -> vec3f {
  var srgb = vec3f(0.92, 0.22, 0.22);
  if (lodLvl == 0u) {
    srgb = vec3f(0.76, 0.25, 0.98);
  } else if (lodLvl == 1u) {
    srgb = vec3f(0.22, 0.54, 0.98);
  } else if (lodLvl == 2u) {
    srgb = vec3f(0.04, 0.82, 0.88);
  } else if (lodLvl == 3u) {
    srgb = vec3f(0.16, 0.84, 0.42);
  } else if (lodLvl == 4u) {
    srgb = vec3f(0.68, 0.88, 0.16);
  } else if (lodLvl == 5u) {
    srgb = vec3f(0.96, 0.76, 0.12);
  } else if (lodLvl == 6u) {
    srgb = vec3f(0.98, 0.46, 0.12);
  }
  return pow(srgb, vec3f(2.2));
}

fn naniteDebugPageColor(pageIdx: u32, posXY: vec2f) -> vec3f {
  if (pageIdx == 0u) {
    // Distinct magenta-slate diagonal stripe identifies always-resident Page 0 coarse root fallback.
    let diag = fract((posXY.x + posXY.y) * 0.125);
    let stripe = select(vec3f(0.32, 0.34, 0.44), vec3f(0.74, 0.26, 0.62), diag < 0.35);
    return pow(stripe, vec3f(2.2));
  }
  return naniteDebugHashColor(pageIdx * 2654435761u + 17u, 0.62, 0.68);
}

fn naniteApplyGeometryDebug(
  baseRgb: vec3f,
  resolveFlags: u32,
  clusterSlot: u32,
  triIdx: u32,
  packedBankCounts: u32,
  ownerPageSlot: u32,
  pageLocalCluster: u32,
  surfNormal: vec3f,
  baryVal: vec3f,
  baryDdx: vec3f,
  baryDdy: vec3f,
  posXY: vec2f,
  hdrScale: f32
) -> vec3f {
  let visMode = (resolveFlags >> 8u) & 7u;
  let wireOn = (resolveFlags & (1u << 11u)) != 0u;
  if (visMode == 0u && !wireOn) {
    return baseRgb;
  }

  var rgb = baseRgb;
  if (visMode != 0u) {
    var albedoDbg = vec3f(0.5);
    if (visMode == 1u) {
      let cSeed = ((ownerPageSlot + 1u) * 73856093u) ^ ((pageLocalCluster + 1u) * 19349663u) ^ (clusterSlot * 83492791u);
      albedoDbg = naniteDebugHashColor(cSeed, 0.56, 0.62);
    } else if (visMode == 2u) {
      let tSeed = (clusterSlot * 1664525u + 1013904223u) ^ (triIdx * 2246822519u);
      albedoDbg = naniteDebugHashColor(tSeed, 0.52, 0.58);
    } else if (visMode == 3u) {
      let lodLvl = (packedBankCounts >> 21u) & 0xfu;
      albedoDbg = naniteDebugLodColor(lodLvl);
    } else if (visMode == 4u) {
      let pageIdx = (packedBankCounts >> 25u) & 0x7fu;
      albedoDbg = naniteDebugPageColor(pageIdx, posXY);
    }

    let nLen = length(surfNormal);
    let nDir = select(vec3f(0.0, 0.0, 1.0), surfNormal / nLen, nLen > 1e-5);
    let keyDir = normalize(vec3f(0.45, 0.55, 0.70));
    let fillDir = normalize(vec3f(-0.55, -0.35, 0.65));
    let ndl = abs(dot(nDir, keyDir));
    let ndf = abs(dot(nDir, fillDir));
    let shade = 0.34 + 0.52 * ndl + 0.18 * ndf;
    rgb = albedoDbg * shade * max(hdrScale, 0.01);
  }

  if (wireOn) {
    let derivMag = max(length(baryDdx), length(baryDdy));
    var wireAlpha = 0.0;
    if (derivMag > 1e-9) {
      let fw = max(abs(baryDdx) + abs(baryDdy), vec3f(1e-6));
      let edgePx = min(baryVal.x / fw.x, min(baryVal.y / fw.y, baryVal.z / fw.z));
      wireAlpha = 1.0 - smoothstep(0.45, 1.25, edgePx);
    } else {
      let minB = min(baryVal.x, min(baryVal.y, baryVal.z));
      wireAlpha = 1.0 - smoothstep(0.0, 0.03, minB);
    }
    let lineRgb = select(
      vec3f(0.16, 0.86, 0.98) * max(hdrScale, 0.01),
      vec3f(0.02, 0.03, 0.04) * max(hdrScale, 0.01),
      visMode != 0u
    );
    rgb = mix(rgb, lineRgb, wireAlpha * select(0.72, 0.82, visMode != 0u));
  }

  return rgb;
}
