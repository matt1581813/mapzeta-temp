// Terrain Nanite fragment shader with per-pixel modified+exaggerated height-atlas normal evaluation,
// narrow-band analytic polygon clipping, pure bathymetric underwater attenuation & dive fog, and debug views.
// STRICT WGSL UNIFORMITY: all `textureSample` and `fwidth` calls execute BEFORE any non-uniform `discard`.

@group(0) @binding(0) var<uniform> tnView: TerrainNaniteUniforms;
@group(0) @binding(1) var<storage, read> tnTiles: array<TerrainTileMeta>;
@group(0) @binding(2) var<storage, read> tnVisiblePatches: array<TerrainPatchNode>;
@group(0) @binding(3) var tnHeightAtlas: texture_2d_array<f32>;
@group(0) @binding(4) var<uniform> tnMod: TerrainModifierUniforms;
@group(0) @binding(5) var tnModOperator: texture_2d_array<f32>;
@group(0) @binding(6) var tnModControl: texture_2d_array<f32>;

@group(2) @binding(0) var tnImagerySampler: sampler;
@group(2) @binding(1) var tnImageryAtlas: texture_2d_array<f32>;
@group(2) @binding(2) var<storage, read> tnTileImageryLayer: array<u32>;

struct TerrainFragIn {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) tileUv: vec2<f32>,
  @location(1) localUv: vec2<f32>,
  @location(2) positionWC: vec3<f32>,
  @location(3) @interpolate(flat) tileSlot: u32,
  @location(4) @interpolate(flat) clusterId: u32,
  @location(5) @interpolate(flat) depthLvl: u32,
  @location(6) @interpolate(flat) isSkirt: u32,
  @location(7) positionRelativeWC: vec3<f32>,
}

/*TERRAIN_NANITE_OUTPUT_STRUCT*/

fn tnSampleEffectiveElev(tileIdx: u32, u: f32, v: f32) -> f32 {
  let atlasLayer = tnTiles[tileIdx].atlasInfo.x;
  let gridSize = tnTiles[tileIdx].atlasInfo.y;
  let halo = tnTiles[tileIdx].atlasInfo.z;
  let refH = tnTiles[tileIdx].anchorHighRefH.w;
  let rawH = tnSampleHeightAtlas(tnHeightAtlas, atlasLayer, gridSize, halo, refH, u, v);
  if (tnMod.counts.x > 0u) {
    let origHL = tnTileOriginHL(tileIdx);
    let spanRad = tnTileSpanRad(tileIdx);
    let ev = tmEvaluateModifiers(
      &tnMod,
      tnModOperator,
      tnModControl,
      origHL.x,
      origHL.y,
      origHL.z,
      origHL.w,
      spanRad.x,
      spanRad.y,
      u,
      v,
      rawH,
      false
    );
    return ev.effectiveHeight;
  }
  return tmApplyExaggeration(rawH, &tnMod);
}

fn tnComputePixelNormalWC(tileIdx: u32, tileUv: vec2<f32>, hasEdit: bool) -> vec3<f32> {
  let gridSize = tnTiles[tileIdx].atlasInfo.y;
  let baseDu = 1.0 / f32(max(2u, gridSize - 1u));
  let du = select(baseDu, min(baseDu, 1.0 / 256.0), hasEdit);
  let u = tileUv.x;
  let v = tileUv.y;

  let hW = tnSampleEffectiveElev(tileIdx, u - du, v);
  let hE = tnSampleEffectiveElev(tileIdx, u + du, v);
  let hS = tnSampleEffectiveElev(tileIdx, u, v - du);
  let hN = tnSampleEffectiveElev(tileIdx, u, v + du);

  let derivs = tnEvalSurfaceDerivatives(tileIdx, u, v);
  let upDir = tnEvalGeodeticUp(tileIdx, u, v);
  let dhDu = (hE - hW) / (2.0 * du);
  let dhDv = (hN - hS) / (2.0 * du);
  let tangE = derivs[0] + upDir * dhDu;
  let tangN = derivs[1] + upDir * dhDv;
  let crossed = cross(tangE, tangN);
  let lenSq = dot(crossed, crossed);
  if (lenSq > 1.0e-12) {
    return crossed * inverseSqrt(lenSq);
  }
  return upDir;
}

fn tnLodPalette(depthLvl: u32) -> vec3<f32> {
  if (depthLvl == 0u) { return vec3<f32>(0.16, 0.36, 0.88); }
  if (depthLvl == 1u) { return vec3<f32>(0.10, 0.72, 0.82); }
  if (depthLvl == 2u) { return vec3<f32>(0.20, 0.82, 0.38); }
  if (depthLvl == 3u) { return vec3<f32>(0.92, 0.78, 0.16); }
  if (depthLvl == 4u) { return vec3<f32>(0.96, 0.42, 0.12); }
  return vec3<f32>(0.92, 0.15, 0.42);
}

@fragment
fn main(input: TerrainFragIn) -> /*TERRAIN_NANITE_RETURN_TYPE*/ {
  // 1. Evaluate raw/modified elevation + narrow-band analytic clip (pure textureLoad: uniformity-safe).
  let atlasLayer = tnTiles[input.tileSlot].atlasInfo.x;
  let gridSize = tnTiles[input.tileSlot].atlasInfo.y;
  let halo = tnTiles[input.tileSlot].atlasInfo.z;
  let refH = tnTiles[input.tileSlot].anchorHighRefH.w;
  let clampedUv = clamp(input.tileUv, vec2<f32>(0.0), vec2<f32>(1.0));
  let rawElev = tnSampleHeightAtlas(tnHeightAtlas, atlasLayer, gridSize, halo, refH, clampedUv.x, clampedUv.y);

  var modEval = TerrainModEval(
    rawElev,
    tmApplyExaggeration(rawElev, &tnMod),
    0.0,
    0u,
    vec4<f32>(0.0, 0.0, 0.0, 0.0)
  );
  if (tnMod.counts.x > 0u || tnMod.counts.y > 0u) {
    let origHL = tnTileOriginHL(input.tileSlot);
    let spanRad = tnTileSpanRad(input.tileSlot);
    modEval = tmEvaluateModifiers(
      &tnMod,
      tnModOperator,
      tnModControl,
      origHL.x,
      origHL.y,
      origHL.z,
      origHL.w,
      spanRad.x,
      spanRad.y,
      clampedUv.x,
      clampedUv.y,
      rawElev,
      true
    );
  }

  // 2. ALL implicit derivative operations (`fwidth`, `textureSample`) MUST run BEFORE `discard` in uniform flow.
  let dhWidth = fwidth(modEval.modifiedHeight);
  var imageryColor = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  if (tnView.hzbFlags.w != 0u) {
    let rawLayer = tnTileImageryLayer[input.tileSlot];
    let hasLayer = rawLayer != 0xffffffffu;
    let safeLayer = select(0u, rawLayer, hasLayer);
    let sampled = textureSample(
      tnImageryAtlas,
      tnImagerySampler,
      vec2<f32>(clampedUv.x, 1.0 - clampedUv.y),
      i32(safeLayer)
    );
    imageryColor = select(vec4<f32>(0.0), sampled, hasLayer);
  }

  // 3. Pixel-exact clip discard (never writes depth; reveals subterranean models cleanly).
  if (modEval.clipped != 0u) {
    discard;
  }

  let debugMode = tnView.counts.y;
  let normalWC = tnComputePixelNormalWC(input.tileSlot, clampedUv, modEval.heightWeight > 0.0);
  let debugScale = /*TERRAIN_NANITE_DEBUG_SCALE*/;
  var outColor: vec4<f32>;

  if (debugMode == 1u) {
    let baseC = tnHashColor(input.clusterId);
    let shade = 0.55 + 0.45 * clamp(dot(normalWC, normalize(input.positionWC)), 0.0, 1.0);
    outColor = vec4<f32>(baseC * shade * debugScale, 1.0);
  } else if (debugMode == 2u) {
    let baseC = tnLodPalette(input.depthLvl);
    let shade = 0.60 + 0.40 * clamp(dot(normalWC, normalize(input.positionWC)), 0.0, 1.0);
    outColor = vec4<f32>(baseC * shade * debugScale, 1.0);
  } else if (debugMode == 3u) {
    let segs = tnView.lodParams.z;
    let gx = floor(clamp(input.localUv.x * segs, 0.0, segs - 0.001));
    let gy = floor(clamp(input.localUv.y * segs, 0.0, segs - 0.001));
    let fx = fract(input.localUv.x * segs);
    let fy = fract(input.localUv.y * segs);
    let triHalf = select(0u, 1u, (fx + fy) > 1.0);
    let triSeed = input.clusterId ^ (u32(gx) * 73856093u) ^ (u32(gy) * 19349663u) ^ (triHalf * 83492791u);
    outColor = vec4<f32>(tnHashColor(triSeed) * debugScale, 1.0);
  } else if (debugMode == 4u) {
    outColor = vec4<f32>((normalWC * 0.5 + vec3<f32>(0.5, 0.5, 0.5)) * debugScale, 1.0);
  } else {
    let baseColor = tnView.baseColor;
    let linearColor = tmSrgbToLinear(baseColor.rgb);
    let isPres = /*TERRAIN_NANITE_IS_PRESENTATION*/;
    let compAlpha = imageryColor.a + baseColor.a * (1.0 - imageryColor.a);

    var surfRgbLinear = imageryColor.rgb + linearColor * baseColor.a * (1.0 - imageryColor.a);
    var surfRgbSrgb = imageryColor.rgb + baseColor.rgb * (1.0 - imageryColor.a);

    if (modEval.fillColor.a > 1.0e-4) {
      let fillLin = tmSrgbToLinear(modEval.fillColor.rgb);
      surfRgbLinear = mix(surfRgbLinear, fillLin, modEval.fillColor.a);
      surfRgbSrgb = mix(surfRgbSrgb, modEval.fillColor.rgb, modEval.fillColor.a);
    }

    if ((tnMod.counts.w & 1u) != 0u && modEval.modifiedHeight < tnMod.exagSea.z) {
      if (isPres) {
        let uwLin = tmApplyUnderwaterAlbedo(&tnMod, tmSrgbToLinear(surfRgbSrgb), modEval.modifiedHeight, dhWidth);
        surfRgbSrgb = tmLinearToSrgb(uwLin);
      } else {
        surfRgbLinear = tmApplyUnderwaterAlbedo(&tnMod, surfRgbLinear, modEval.modifiedHeight, dhWidth);
      }
    }

    outColor = /*TERRAIN_NANITE_SHADE_COLOR*/;

    let fog = tmComputeUnderwaterFog(&tnMod, modEval.effectiveHeight, input.positionRelativeWC, isPres, debugScale);
    outColor = vec4<f32>(outColor.rgb * fog.w + fog.rgb, outColor.a);
  }
  /*TERRAIN_NANITE_RETURN_STMT*/
}
