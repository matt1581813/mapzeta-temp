// Route B fragment shader for native irregular Quantized-Mesh TIN clusters.
// Supports pixel-exact narrow-band polygon clipping, pure bathymetric underwater attenuation & dive fog,
// physical solar lighting, SDR/HDR, TAA 3-attachment output, and UE5-style Nanite debug views.
// STRICT WGSL UNIFORMITY: all `textureSample` and `fwidth` calls execute BEFORE any non-uniform `discard`.

struct TerrainTinUniforms {
  relativeViewProjection: mat4x4<f32>,
  cameraHigh: vec4<f32>,
  cameraLow: vec4<f32>,
  baseColor: vec4<f32>,
  frustumPlanes: array<vec4<f32>, 6>,
  cameraScaled: vec4<f32>,
  ellipsoidInvRadii: vec4<f32>,
  counts: vec4<u32>,
  prevRelativeViewProjection: mat4x4<f32>,
  prevCameraHigh: vec4<f32>,
  prevCameraLow: vec4<f32>,
}

struct TerrainTinTileAnchor {
  anchorHighMinH: vec4<f32>,
  anchorLowMaxH: vec4<f32>,
  tileInfo: vec4<u32>,
  upRef: vec4<f32>,
  eastRef: vec4<f32>,
  northRef: vec4<f32>,
  rectOriginHL: vec4<f32>,
  rectSpan: vec4<f32>,
}

@group(0) @binding(0) var<uniform> tinView: TerrainTinUniforms;
@group(0) @binding(1) var<storage, read> tinTiles: array<TerrainTinTileAnchor>;
@group(0) @binding(6) var<uniform> tinMod: TerrainModifierUniforms;
@group(0) @binding(7) var tinModOperator: texture_2d_array<f32>;
@group(0) @binding(8) var tinModControl: texture_2d_array<f32>;

@group(2) @binding(0) var tinImagerySampler: sampler;
@group(2) @binding(1) var tinImageryAtlas: texture_2d_array<f32>;
@group(2) @binding(2) var<storage, read> tinTileImageryLayer: array<u32>;

struct TerrainTinFragIn {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) normalWC: vec3<f32>,
  @location(1) positionWC: vec3<f32>,
  @location(2) positionRelativeWC: vec3<f32>,
  @location(3) @interpolate(flat) clusterId: u32,
  @location(4) @interpolate(flat) triId: u32,
  @location(5) @interpolate(flat) tileLevel: u32,
  @location(6) tileUv: vec2<f32>,
  @location(7) @interpolate(flat) tileSlot: u32,
  @location(8) elevInfo: vec2<f32>,
}

/*TERRAIN_NANITE_OUTPUT_STRUCT*/

fn tinHashColor(seedVal: u32) -> vec3<f32> {
  var h = seedVal * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  h = (h >> 22u) ^ h;
  let r = f32((h >> 0u) & 255u) / 255.0;
  let g = f32((h >> 8u) & 255u) / 255.0;
  let b = f32((h >> 16u) & 255u) / 255.0;
  return vec3<f32>(0.22 + r * 0.72, 0.22 + g * 0.72, 0.22 + b * 0.72);
}

fn tinLevelPalette(level: u32) -> vec3<f32> {
  let band = level % 6u;
  if (band == 0u) { return vec3<f32>(0.16, 0.36, 0.88); }
  if (band == 1u) { return vec3<f32>(0.10, 0.72, 0.82); }
  if (band == 2u) { return vec3<f32>(0.20, 0.82, 0.38); }
  if (band == 3u) { return vec3<f32>(0.92, 0.78, 0.16); }
  if (band == 4u) { return vec3<f32>(0.96, 0.42, 0.12); }
  return vec3<f32>(0.92, 0.15, 0.42);
}

@fragment
fn main(input: TerrainTinFragIn) -> /*TERRAIN_NANITE_RETURN_TYPE*/ {
  let clampedUv = clamp(input.tileUv, vec2<f32>(0.0), vec2<f32>(1.0));
  var modEval = TerrainModEval(
    input.elevInfo.x,
    input.elevInfo.y,
    0.0,
    0u,
    vec4<f32>(0.0, 0.0, 0.0, 0.0)
  );
  if (tinMod.counts.x > 0u || tinMod.counts.y > 0u) {
    let tile = tinTiles[input.tileSlot];
    if (tile.rectSpan.x > 0.0 && tile.rectSpan.y > 0.0) {
      modEval = tmEvaluateModifiers(
        &tinMod,
        tinModOperator,
        tinModControl,
        tile.rectOriginHL.x,
        tile.rectOriginHL.y,
        tile.rectOriginHL.z,
        tile.rectOriginHL.w,
        tile.rectSpan.x,
        tile.rectSpan.y,
        clampedUv.x,
        clampedUv.y,
        input.elevInfo.x,
        true
      );
    }
  }

  // ALL implicit derivative operations (`fwidth`, `textureSample`) MUST execute BEFORE `discard` in uniform flow.
  let dhWidth = fwidth(input.elevInfo.x);
  var imageryColor = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  if (tinView.prevCameraLow.w > 0.5) {
    let rawLayer = tinTileImageryLayer[input.tileSlot];
    let hasLayer = rawLayer != 0xffffffffu;
    let safeLayer = select(0u, rawLayer, hasLayer);
    let sampled = textureSample(
      tinImageryAtlas,
      tinImagerySampler,
      vec2<f32>(clampedUv.x, 1.0 - clampedUv.y),
      i32(safeLayer)
    );
    imageryColor = select(vec4<f32>(0.0), sampled, hasLayer);
  }

  if (modEval.clipped != 0u) {
    discard;
  }

  let debugMode = tinView.counts.y;
  let nLenSq = dot(input.normalWC, input.normalWC);
  let normalWC = select(normalize(input.positionWC), input.normalWC * inverseSqrt(nLenSq), nLenSq > 1.0e-12);
  let debugScale = /*TERRAIN_NANITE_DEBUG_SCALE*/;
  var outColor: vec4<f32>;

  if (debugMode == 1u) {
    let baseC = tinHashColor(input.clusterId + 17u);
    let shade = 0.55 + 0.45 * clamp(dot(normalWC, normalize(input.positionWC)), 0.0, 1.0);
    outColor = vec4<f32>(baseC * shade * debugScale, 1.0);
  } else if (debugMode == 2u) {
    let baseC = tinLevelPalette(input.tileLevel);
    let shade = 0.60 + 0.40 * clamp(dot(normalWC, normalize(input.positionWC)), 0.0, 1.0);
    outColor = vec4<f32>(baseC * shade * debugScale, 1.0);
  } else if (debugMode == 3u) {
    let triSeed = (input.clusterId * 4099u) ^ (input.triId * 73856093u) ^ 19349663u;
    outColor = vec4<f32>(tinHashColor(triSeed) * debugScale, 1.0);
  } else if (debugMode == 4u) {
    outColor = vec4<f32>((normalWC * 0.5 + vec3<f32>(0.5, 0.5, 0.5)) * debugScale, 1.0);
  } else {
    let baseColor = tinView.baseColor;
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

    if ((tinMod.counts.w & 1u) != 0u && input.elevInfo.x < tinMod.exagSea.z) {
      if (isPres) {
        let uwLin = tmApplyUnderwaterAlbedo(&tinMod, tmSrgbToLinear(surfRgbSrgb), input.elevInfo.x, dhWidth);
        surfRgbSrgb = tmLinearToSrgb(uwLin);
      } else {
        surfRgbLinear = tmApplyUnderwaterAlbedo(&tinMod, surfRgbLinear, input.elevInfo.x, dhWidth);
      }
    }

    outColor = /*TERRAIN_NANITE_SHADE_COLOR*/;

    let fog = tmComputeUnderwaterFog(&tinMod, input.elevInfo.y, input.positionRelativeWC, isPres, debugScale);
    outColor = vec4<f32>(outColor.rgb * fog.w + fog.rgb, outColor.a);
  }
  /*TERRAIN_NANITE_RETURN_STMT*/
}
