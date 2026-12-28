// Pure-GPU per-feature 3x4 affine vertex transform + inline double-buffered per-draw local AABB reduction.
// Prepended with featureTransformMath.wgsl (mzFloatToOrderedU32). Uses 5 storage buffers (<= 8 WebGPU 1.0 Core).
// drawBounds layout (16 u32 = 64 B per draw):
//   - bank 0: [drawIndex * 16 + 0 .. 7] = [oxMin, oyMin, ozMin, oxMax, oyMax, ozMax, validFlag, 0]
//   - bank 1: [drawIndex * 16 + 8 .. 15] = [oxMin, oyMin, ozMin, oxMax, oyMax, ozMax, validFlag, 0]
struct GltfVertexTransformParams {
  // x: vertexCount (or drawCount for init), y: localCount, z: drawIndex, w: flags (bit0: hasVertexLocalIds)
  info: vec4u,
  // x: constLocalId, y: matrixTableWordOffset, z: writeBank (0 or 1), w: 0
  extra: vec4u,
}

@group(0) @binding(0) var<uniform> vp: GltfVertexTransformParams;
@group(0) @binding(1) var<storage, read> srcPositions: array<f32>;
@group(0) @binding(2) var<storage, read> vertexLocalIds: array<u32>;
@group(0) @binding(3) var<storage, read> transformTable: array<u32>;
@group(0) @binding(4) var<storage, read_write> dstPositions: array<f32>;
@group(0) @binding(5) var<storage, read_write> drawBounds: array<atomic<u32>>;

var<workgroup> wgMin: array<vec3f, 64>;
var<workgroup> wgMax: array<vec3f, 64>;
var<workgroup> wgValid: array<u32, 64>;

@compute @workgroup_size(64)
fn initGltfDrawBounds(@builtin(global_invocation_id) gid: vec3u) {
  let drawIdx = gid.x;
  if (drawIdx >= vp.info.x) {
    return;
  }
  let base = drawIdx * 16u + (vp.extra.z & 1u) * 8u;
  atomicStore(&drawBounds[base], 0xffffffffu);
  atomicStore(&drawBounds[base + 1u], 0xffffffffu);
  atomicStore(&drawBounds[base + 2u], 0xffffffffu);
  atomicStore(&drawBounds[base + 3u], 0u);
  atomicStore(&drawBounds[base + 4u], 0u);
  atomicStore(&drawBounds[base + 5u], 0u);
  atomicStore(&drawBounds[base + 6u], 0u);
  atomicStore(&drawBounds[base + 7u], 0u);
}

@compute @workgroup_size(64)
fn transformGltfVertices(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let vid = gid.x;
  let isValid = vid < vp.info.x;
  var outPos = vec3f(0.0);

  if (isValid) {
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

    outPos = pos;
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

  // Barrier-safe workgroup min/max reduction (no early return before workgroupBarrier).
  wgMin[lane] = select(vec3f(1e30), outPos, isValid);
  wgMax[lane] = select(vec3f(-1e30), outPos, isValid);
  wgValid[lane] = select(0u, 1u, isValid);
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      wgMin[lane] = min(wgMin[lane], wgMin[lane + stride]);
      wgMax[lane] = max(wgMax[lane], wgMax[lane + stride]);
      wgValid[lane] |= wgValid[lane + stride];
    }
    workgroupBarrier();
  }

  if (lane == 0u && wgValid[0u] != 0u) {
    let base = vp.info.z * 16u + (vp.extra.z & 1u) * 8u;
    atomicMin(&drawBounds[base], mzFloatToOrderedU32(wgMin[0u].x));
    atomicMin(&drawBounds[base + 1u], mzFloatToOrderedU32(wgMin[0u].y));
    atomicMin(&drawBounds[base + 2u], mzFloatToOrderedU32(wgMin[0u].z));
    atomicMax(&drawBounds[base + 3u], mzFloatToOrderedU32(wgMax[0u].x));
    atomicMax(&drawBounds[base + 4u], mzFloatToOrderedU32(wgMax[0u].y));
    atomicMax(&drawBounds[base + 5u], mzFloatToOrderedU32(wgMax[0u].z));
    atomicStore(&drawBounds[base + 6u], 1u);
  }
}
