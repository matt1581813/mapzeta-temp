// Pick identity shader for fractured pieces. Appended to translateHighLowRelativeToEye.wgsl + fractureSurface.wgsl.
@group(3) @binding(0) var<uniform> fracPickToken: u32;

struct ShardPickOut {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) id: vec4u,
}

@vertex
fn vsFracturePick(v: ShardVertexIn) -> ShardPickOut {
  var result: ShardPickOut;
  let pieceIdx = v.vertTag.x;
  let pm = fracPieceMeta[pieceIdx];
  if (pm.info.y == 0u) {
    result.position = vec4f(0.0, 0.0, 2.0, 1.0);
    result.id = vec4u(0u);
    return result;
  }
  let grp = fracGroupFrames[pm.info.x];
  let currSlot = fracFrame.slotInfo.x;
  let localMoved = transformByPieceMat(currSlot, pieceIdx, v.posLocal);
  result.position = projectGroupPoint(
    grp,
    localMoved,
    fracFrame.currRelativeVP,
    fracFrame.currCamHigh.xyz,
    fracFrame.currCamLow.xyz
  );
  // x: pick resolver token, y: globalPieceIndex, z: surfaceKind (0=ext, 1=int), w: fractureLevel
  result.id = vec4u(fracPickToken, pieceIdx, v.vertTag.y, pm.info.w);
  return result;
}

@fragment
fn fsFracturePick(inData: ShardPickOut) -> @location(0) vec4u {
  return inData.id;
}
