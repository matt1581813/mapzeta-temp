// Instanced GPU-driven Terrain Nanite vertex shader (1 single drawIndexedIndirect for all visible clusters).
// Evaluates 4x4 bicubic WGS84 patch + r32float height atlas + bidirectional modification map + vertical exaggeration + CDLOD morphing + proportional skirts.

@group(0) @binding(0) var<uniform> tnView: TerrainNaniteUniforms;
@group(0) @binding(1) var<storage, read> tnTiles: array<TerrainTileMeta>;
@group(0) @binding(2) var<storage, read> tnVisiblePatches: array<TerrainPatchNode>;
@group(0) @binding(3) var tnHeightAtlas: texture_2d_array<f32>;
@group(0) @binding(4) var<uniform> tnMod: TerrainModifierUniforms;
@group(0) @binding(5) var tnModOperator: texture_2d_array<f32>;
@group(0) @binding(6) var tnModControl: texture_2d_array<f32>;

struct TerrainVertOut {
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

@vertex
fn main(
  @location(0) patchCoord: vec4<f32>,
  @builtin(instance_index) instIdx: u32
) -> TerrainVertOut {
  let node = tnVisiblePatches[instIdx];
  let tileIdx = node.tileSlot;
  let depthLvl = node.packedDepthMorph & 255u;
  let morphAmt = f32((node.packedDepthMorph >> 8u) & 65535u) / 65535.0;

  let invScale = 1.0 / f32(1u << depthLvl);
  let uBase = f32(node.patchX) * invScale;
  let vBase = f32(node.patchY) * invScale;

  // CDLOD smooth morphing: blend odd vertices smoothly toward even coarser grid positions before split.
  let localU = patchCoord.x;
  let localV = patchCoord.y;
  let isSkirtFlag = patchCoord.z;
  let gridSegs = tnView.lodParams.z;
  let gx = round(localU * gridSegs);
  let gy = round(localV * gridSegs);
  let oddX = gx - floor(gx * 0.5) * 2.0;
  let oddY = gy - floor(gy * 0.5) * 2.0;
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

  var surfaceElev = tmApplyExaggeration(rawElev, &tnMod);
  if (tnMod.counts.x > 0u) {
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
      false
    );
    surfaceElev = modEval.effectiveHeight;
  }

  // Strict skirt invariant: modify & exaggerate surface elevation first, then drop skirt scaled by max(1, E).
  let skirtDrop = tnComputeSkirtDrop(tileIdx, invScale, tnMod.exagSea.x);
  let elev = surfaceElev - isSkirtFlag * skirtDrop;

  let relPos = baseRel + upDir * elev;
  let tileRte = translateHighLowRelativeToEye(
    tnTiles[tileIdx].anchorHighRefH.xyz,
    tnTiles[tileIdx].anchorLowErr.xyz,
    tnView.cameraHigh.xyz,
    tnView.cameraLow.xyz
  );
  let posRte = tileRte + relPos;

  var vOut: TerrainVertOut;
  vOut.clipPos = tnView.relativeViewProjection * vec4<f32>(posRte, 1.0);
  vOut.tileUv = vec2<f32>(tileU, tileV);
  vOut.localUv = vec2<f32>(localU, localV);
  vOut.positionWC = (tnTiles[tileIdx].anchorHighRefH.xyz + tnTiles[tileIdx].anchorLowErr.xyz) + relPos;
  vOut.tileSlot = tileIdx;
  vOut.clusterId = (tileIdx * 4099u) ^ (depthLvl * 65537u) ^ (node.patchX * 131u) ^ (node.patchY * 19937u);
  vOut.depthLvl = depthLvl;
  vOut.isSkirt = u32(isSkirtFlag);
  vOut.positionRelativeWC = posRte;
  return vOut;
}
