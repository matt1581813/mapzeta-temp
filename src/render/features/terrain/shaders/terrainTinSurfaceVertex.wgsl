// Route B Programmable Vertex-Pulling vertex shader for native irregular Quantized-Mesh TIN clusters.
// Supports exact per-vertex geodetic vertical exaggeration, skirt invariant preservation,
// bidirectional modification map displacement, and analytic inverse-transpose normal correction.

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

struct TerrainTinClusterMeta {
  boundSphere: vec4<f32>,
  normalCone: vec4<f32>,
  geomSpan: vec4<u32>,
  metaInfo: vec4<u32>,
  enuMin: vec4<f32>,
  enuMax: vec4<f32>,
}

struct TerrainTinVertex {
  posRelU: vec4<f32>,
  normV: vec4<f32>,
  upHeight: vec4<f32>,
}

@group(0) @binding(0) var<uniform> tinView: TerrainTinUniforms;
@group(0) @binding(1) var<storage, read> tinTiles: array<TerrainTinTileAnchor>;
@group(0) @binding(2) var<storage, read> tinClusters: array<TerrainTinClusterMeta>;
@group(0) @binding(3) var<storage, read> tinVisibleIds: array<u32>;
@group(0) @binding(4) var<storage, read> tinVertices: array<TerrainTinVertex>;
@group(0) @binding(5) var<storage, read> tinIndices: array<u32>;
@group(0) @binding(6) var<uniform> tinMod: TerrainModifierUniforms;
@group(0) @binding(7) var tinModOperator: texture_2d_array<f32>;
@group(0) @binding(8) var tinModControl: texture_2d_array<f32>;

struct TerrainTinVertOut {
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

@vertex
fn main(
  @builtin(vertex_index) vertIdx: u32,
  @builtin(instance_index) instIdx: u32
) -> TerrainTinVertOut {
  var vOut: TerrainTinVertOut;
  let clusterId = tinVisibleIds[instIdx];
  let cluster = tinClusters[clusterId];
  let triCount = cluster.geomSpan.w & 255u;
  let triIdx = vertIdx / 3u;

  if (triIdx >= triCount) {
    vOut.clipPos = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    vOut.normalWC = vec3<f32>(0.0, 0.0, 1.0);
    vOut.positionWC = vec3<f32>(0.0, 0.0, 0.0);
    vOut.positionRelativeWC = vec3<f32>(0.0, 0.0, 0.0);
    vOut.clusterId = clusterId;
    vOut.triId = triIdx;
    vOut.tileLevel = cluster.metaInfo.y;
    vOut.tileUv = vec2<f32>(0.0, 0.0);
    vOut.tileSlot = 0u;
    vOut.elevInfo = vec2<f32>(0.0, 0.0);
    return vOut;
  }

  let tileSlot = cluster.geomSpan.x;
  let vertexBase = cluster.geomSpan.y;
  let indexBase = cluster.geomSpan.z;
  let localVert = tinIndices[indexBase + vertIdx];
  let vtx = tinVertices[vertexBase + localVert];
  let tile = tinTiles[tileSlot];
  let uv = vec2<f32>(vtx.posRelU.w, vtx.normV.w);
  let upWC = vtx.upHeight.xyz;
  let surfRawH = vtx.upHeight.w;
  let isSkirtVert = localVert >= tile.tileInfo.w;

  var modH = surfRawH;
  var effH = tmApplyExaggeration(surfRawH, &tinMod);
  var modWeight = 0.0;
  if (tinMod.counts.x > 0u && tile.rectSpan.x > 0.0 && tile.rectSpan.y > 0.0) {
    let modEval = tmEvaluateModifiers(
      &tinMod,
      tinModOperator,
      tinModControl,
      tile.rectOriginHL.x,
      tile.rectOriginHL.y,
      tile.rectOriginHL.z,
      tile.rectOriginHL.w,
      tile.rectSpan.x,
      tile.rectSpan.y,
      uv.x,
      uv.y,
      surfRawH,
      false
    );
    modH = modEval.modifiedHeight;
    effH = modEval.effectiveHeight;
    modWeight = modEval.heightWeight;
  }

  // Exact skirt invariant: baked skirt already sits at (surfRawH - skirtH); target skirt sits at (effH - skirtH * max(1, E)).
  let exag = tinMod.exagSea.x;
  let skirtExtraDrop = select(0.0, tile.upRef.w * max(0.0, exag - 1.0), isSkirtVert);
  let deltaH = (effH - surfRawH) - skirtExtraDrop;
  let posRel = vtx.posRelU.xyz + upWC * deltaH;

  var adjNormal = tmExaggerateNormal(vtx.normV.xyz, upWC, exag);
  if (modWeight > 0.0) {
    adjNormal = normalize(mix(adjNormal, upWC, clamp(modWeight, 0.0, 1.0)));
  }

  let tileRte = translateHighLowRelativeToEye(
    tile.anchorHighMinH.xyz,
    tile.anchorLowMaxH.xyz,
    tinView.cameraHigh.xyz,
    tinView.cameraLow.xyz
  );
  let posRte = tileRte + posRel;

  vOut.clipPos = tinView.relativeViewProjection * vec4<f32>(posRte, 1.0);
  vOut.normalWC = adjNormal;
  vOut.positionWC = (tile.anchorHighMinH.xyz + tile.anchorLowMaxH.xyz) + posRel;
  vOut.positionRelativeWC = posRte;
  vOut.clusterId = cluster.metaInfo.x;
  vOut.triId = triIdx;
  vOut.tileLevel = cluster.metaInfo.y;
  vOut.tileUv = uv;
  vOut.tileSlot = tileSlot;
  vOut.elevInfo = vec2<f32>(modH, effH);
  return vOut;
}
