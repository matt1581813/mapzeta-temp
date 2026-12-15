// Pure-GPU per-feature 3x4 affine vertex transform for static glTF primitives.
struct GltfVertexTransformParams {
  // x: vertexCount, y: localCount, z: drawIndex, w: flags (bit0: hasVertexLocalIds)
  info: vec4u,
  // x: constLocalId, y: matrixTableWordOffset, z: 0, w: 0
  extra: vec4u,
}

@group(0) @binding(0) var<uniform> vp: GltfVertexTransformParams;
@group(0) @binding(1) var<storage, read> srcPositions: array<f32>;
@group(0) @binding(2) var<storage, read> vertexLocalIds: array<u32>;
@group(0) @binding(3) var<storage, read> transformTable: array<u32>;
@group(0) @binding(4) var<storage, read_write> dstPositions: array<f32>;

@compute @workgroup_size(64)
fn transformGltfVertices(@builtin(global_invocation_id) gid: vec3u) {
  let vid = gid.x;
  if (vid >= vp.info.x) {
    return;
  }
  let pBase = vid * 3u;
  let pos = vec3f(srcPositions[pBase], srcPositions[pBase + 1u], srcPositions[pBase + 2u]);
  let hasVertIds = (vp.info.w & 1u) != 0u;
  var localId = vp.extra.x;
  if (hasVertIds) {
    localId = vertexLocalIds[vid];
  }
  let matBase = vp.extra.y;
  let hdrFlags = transformTable[matBase];
  let matLocalCount = transformTable[matBase + 1u];

  var outPos = pos;
  if (localId < matLocalCount) {
    let activeParity = hdrFlags & 1u;
    let mOff = matBase + 4u + localId * 24u + activeParity * 12u;
    let r0 = vec4f(
      bitcast<f32>(transformTable[mOff]),
      bitcast<f32>(transformTable[mOff + 1u]),
      bitcast<f32>(transformTable[mOff + 2u]),
      bitcast<f32>(transformTable[mOff + 3u])
    );
    let r1 = vec4f(
      bitcast<f32>(transformTable[mOff + 4u]),
      bitcast<f32>(transformTable[mOff + 5u]),
      bitcast<f32>(transformTable[mOff + 6u]),
      bitcast<f32>(transformTable[mOff + 7u])
    );
    let r2 = vec4f(
      bitcast<f32>(transformTable[mOff + 8u]),
      bitcast<f32>(transformTable[mOff + 9u]),
      bitcast<f32>(transformTable[mOff + 10u]),
      bitcast<f32>(transformTable[mOff + 11u])
    );
    let p4 = vec4f(pos, 1.0);
    outPos = vec3f(dot(r0, p4), dot(r1, p4), dot(r2, p4));
  }
  dstPositions[pBase] = outPos.x;
  dstPositions[pBase + 1u] = outPos.y;
  dstPositions[pBase + 2u] = outPos.z;
}
