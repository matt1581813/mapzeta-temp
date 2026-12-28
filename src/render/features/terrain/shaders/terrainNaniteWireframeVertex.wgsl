// Terrain Nanite (Route C) vertex-pulling wireframe overlay sharing the GPU-culled indirect patch list.
// Synchronized with bidirectional modification map displacement, vertical exaggeration, and clip discard.

@group(0) @binding(0) var<uniform> tnView: TerrainNaniteUniforms;
@group(0) @binding(1) var<storage, read> tnTiles: array<TerrainTileMeta>;
@group(0) @binding(2) var<storage, read> tnVisiblePatches: array<TerrainPatchNode>;
@group(0) @binding(3) var tnHeightAtlas: texture_2d_array<f32>;
@group(0) @binding(4) var<uniform> tnMod: TerrainModifierUniforms;
@group(0) @binding(5) var tnModOperator: texture_2d_array<f32>;
@group(0) @binding(6) var tnModControl: texture_2d_array<f32>;

struct TerrainWireVertOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) @interpolate(flat) depthLvl: u32,
  @location(1) tileUv: vec2<f32>,
  @location(2) @interpolate(flat) tileSlot: u32,
}

struct WireCornerEval {
  posRte: vec3<f32>,
  tileUv: vec2<f32>,
  clipped: u32,
}

fn tnEvalPatchCornerRte(
  tileIdx: u32,
  tileRte: vec3<f32>,
  uBase: f32,
  vBase: f32,
  invScale: f32,
  morphAmt: f32,
  gridSegs: f32,
  col: u32,
  row: u32
) -> WireCornerEval {
  let localU = f32(col) / gridSegs;
  let localV = 1.0 - f32(row) / gridSegs;
  let oddX = f32(col & 1u);
  let oddY = f32(row & 1u);
  let morphU = localU - (oddX / gridSegs) * morphAmt;
  let morphV = localV - (oddY / gridSegs) * morphAmt;
  let tileU = clamp(uBase + morphU * invScale, 0.0, 1.0);
  let tileV = clamp(vBase + morphV * invScale, 0.0, 1.0);

  let atlasLayer = tnTiles[tileIdx].atlasInfo.x;
  let gridSize = tnTiles[tileIdx].atlasInfo.y;
  let halo = tnTiles[tileIdx].atlasInfo.z;
  let refH = tnTiles[tileIdx].anchorHighRefH.w;

  let baseRel = tnEvalSurfacePos(tileIdx, tileU, tileV);
  let upDir = tnEvalGeodeticUp(tileIdx, tileU, tileV);
  let rawElev = tnSampleHeightAtlas(tnHeightAtlas, atlasLayer, gridSize, halo, refH, tileU, tileV);
  var elev = tmApplyExaggeration(rawElev, &tnMod);
  var clipped = 0u;
  if (tnMod.counts.x > 0u || tnMod.counts.y > 0u) {
    let origHL = tnTileOriginHL(tileIdx);
    let spanRad = tnTileSpanRad(tileIdx);
    let modEval = tmEvaluateModifiers(
      &tnMod,
      tnModOperator,
      tnModControl,
      origHL.x,
      origHL.y,
      origHL.z,
      origHL.w,
      spanRad.x,
      spanRad.y,
      tileU,
      tileV,
      rawElev,
      true
    );
    elev = modEval.effectiveHeight;
    clipped = modEval.clipped;
  }
  return WireCornerEval(tileRte + baseRel + upDir * elev, vec2<f32>(tileU, tileV), clipped);
}

@vertex
fn main(
  @builtin(vertex_index) vertIdx: u32,
  @builtin(instance_index) instIdx: u32
) -> TerrainWireVertOut {
  var vOut: TerrainWireVertOut;
  let node = tnVisiblePatches[instIdx];
  let tileIdx = node.tileSlot;
  let depthLvl = node.packedDepthMorph & 255u;
  let morphAmt = f32((node.packedDepthMorph >> 8u) & 65535u) / 65535.0;

  let segsU = u32(max(1.0, round(tnView.lodParams.z)));
  let gridSegs = f32(segsU);
  let triIdx = vertIdx / 6u;
  let cellIdx = triIdx >> 1u;
  let row = cellIdx / segsU;
  let col = cellIdx - row * segsU;

  let invScale = 1.0 / f32(1u << depthLvl);
  let uBase = f32(node.patchX) * invScale;
  let vBase = f32(node.patchY) * invScale;
  let tileRte = translateHighLowRelativeToEye(
    tnTiles[tileIdx].anchorHighRefH.xyz,
    tnTiles[tileIdx].anchorLowErr.xyz,
    tnView.cameraHigh.xyz,
    tnView.cameraLow.xyz
  );

  let secondHalf = (triIdx & 1u) != 0u;
  let c0Col = select(col, col + 1u, secondHalf);
  let c0Row = row;
  let c1Col = col;
  let c1Row = row + 1u;
  let c2Col = col + 1u;
  let c2Row = select(row, row + 1u, secondHalf);

  let e0 = tnEvalPatchCornerRte(tileIdx, tileRte, uBase, vBase, invScale, morphAmt, gridSegs, c0Col, c0Row);
  let e1 = tnEvalPatchCornerRte(tileIdx, tileRte, uBase, vBase, invScale, morphAmt, gridSegs, c1Col, c1Row);
  let e2 = tnEvalPatchCornerRte(tileIdx, tileRte, uBase, vBase, invScale, morphAmt, gridSegs, c2Col, c2Row);

  if (
    dot(cross(e1.posRte - e0.posRte, e2.posRte - e0.posRte), e0.posRte) >= 0.0 ||
    (e0.clipped != 0u && e1.clipped != 0u && e2.clipped != 0u)
  ) {
    vOut.clipPos = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    vOut.depthLvl = depthLvl;
    vOut.tileUv = vec2<f32>(0.0, 0.0);
    vOut.tileSlot = tileIdx;
    return vOut;
  }

  let edgeSlot = vertIdx % 6u;
  var posRte = e0.posRte;
  var tileUv = e0.tileUv;
  if (edgeSlot == 1u || edgeSlot == 2u) {
    posRte = e1.posRte;
    tileUv = e1.tileUv;
  } else if (edgeSlot == 3u || edgeSlot == 4u) {
    posRte = e2.posRte;
    tileUv = e2.tileUv;
  }

  var clip = tnView.relativeViewProjection * vec4<f32>(posRte, 1.0);
  clip.z = min(clip.w, clip.z * 1.0005);
  vOut.clipPos = clip;
  vOut.depthLvl = depthLvl;
  vOut.tileUv = tileUv;
  vOut.tileSlot = tileIdx;
  return vOut;
}
