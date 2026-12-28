// Route B Vertex-Pulling wireframe overlay for native irregular Quantized-Mesh TIN clusters.
// Synchronized with vertical exaggeration, bidirectional modification map displacement, and clip discard.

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

struct TerrainTinWireOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) @interpolate(flat) depthLvl: u32,
  @location(1) tileUv: vec2<f32>,
  @location(2) @interpolate(flat) tileSlot: u32,
}

struct TinWireCorner {
  posRte: vec3<f32>,
  uv: vec2<f32>,
  clipped: u32,
}

fn tinEvalWireVertex(tile: TerrainTinTileAnchor, tileRte: vec3<f32>, vtx: TerrainTinVertex) -> TinWireCorner {
  let uv = vec2<f32>(vtx.posRelU.w, vtx.normV.w);
  let surfRawH = vtx.upHeight.w;
  var effH = tmApplyExaggeration(surfRawH, &tinMod);
  var clipped = 0u;
  if ((tinMod.counts.x > 0u || tinMod.counts.y > 0u) && tile.rectSpan.x > 0.0 && tile.rectSpan.y > 0.0) {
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
      true
    );
    effH = modEval.effectiveHeight;
    clipped = modEval.clipped;
  }
  let deltaH = effH - surfRawH;
  return TinWireCorner(tileRte + vtx.posRelU.xyz + vtx.upHeight.xyz * deltaH, uv, clipped);
}

@vertex
fn main(
  @builtin(vertex_index) vertIdx: u32,
  @builtin(instance_index) instIdx: u32
) -> TerrainTinWireOut {
  var vOut: TerrainTinWireOut;
  let clusterId = tinVisibleIds[instIdx];
  let cluster = tinClusters[clusterId];
  let triCount = cluster.geomSpan.w & 255u;
  let isSkirt = (cluster.geomSpan.w & 256u) != 0u;
  let triIdx = vertIdx / 6u;

  if (isSkirt || triIdx >= triCount) {
    vOut.clipPos = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    vOut.depthLvl = cluster.metaInfo.y;
    vOut.tileUv = vec2<f32>(0.0, 0.0);
    vOut.tileSlot = 0u;
    return vOut;
  }

  let tileSlot = cluster.geomSpan.x;
  let vertexBase = cluster.geomSpan.y;
  let indexBase = cluster.geomSpan.z;
  let tile = tinTiles[tileSlot];
  let tileRte = translateHighLowRelativeToEye(
    tile.anchorHighMinH.xyz,
    tile.anchorLowMaxH.xyz,
    tinView.cameraHigh.xyz,
    tinView.cameraLow.xyz
  );

  let triBase = indexBase + triIdx * 3u;
  let c0 = tinEvalWireVertex(tile, tileRte, tinVertices[vertexBase + tinIndices[triBase + 0u]]);
  let c1 = tinEvalWireVertex(tile, tileRte, tinVertices[vertexBase + tinIndices[triBase + 1u]]);
  let c2 = tinEvalWireVertex(tile, tileRte, tinVertices[vertexBase + tinIndices[triBase + 2u]]);
  let faceNormal = cross(c1.posRte - c0.posRte, c2.posRte - c0.posRte);
  let isOrtho = tinView.counts.w != 0u;
  let viewDir = select(
    c0.posRte,
    vec3<f32>(tinView.cameraHigh.w, tinView.cameraLow.w, tinView.ellipsoidInvRadii.w),
    isOrtho
  );
  if (
    dot(faceNormal, viewDir) >= 0.0 ||
    (c0.clipped != 0u && c1.clipped != 0u && c2.clipped != 0u)
  ) {
    vOut.clipPos = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    vOut.depthLvl = cluster.metaInfo.y;
    vOut.tileUv = vec2<f32>(0.0, 0.0);
    vOut.tileSlot = tileSlot;
    return vOut;
  }

  let edgeSlot = vertIdx % 6u;
  var posRte = c0.posRte;
  var uv = c0.uv;
  if (edgeSlot == 1u || edgeSlot == 2u) {
    posRte = c1.posRte;
    uv = c1.uv;
  } else if (edgeSlot == 3u || edgeSlot == 4u) {
    posRte = c2.posRte;
    uv = c2.uv;
  }

  var clip = tinView.relativeViewProjection * vec4<f32>(posRte, 1.0);
  clip.z = min(clip.w, clip.z * 1.0005);
  vOut.clipPos = clip;
  vOut.depthLvl = cluster.metaInfo.y;
  vOut.tileUv = uv;
  vOut.tileSlot = tileSlot;
  return vOut;
}
