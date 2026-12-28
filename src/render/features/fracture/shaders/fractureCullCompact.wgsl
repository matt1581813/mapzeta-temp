// GPU piece-level frustum + Two-Pass / Final-HZB culling & contiguous uint32 index compaction for FeatureFractureRuntime.
// Prepended with translateHighLowRelativeToEye.wgsl and fullyOccluded.wgsl (binding 0 pyramid).
// Uses exactly 8 storage buffers (WebGPU 1.0 Core limit); writes indirectArgs strictly in isolated compute passes.

struct FractureCullUniforms {
  relativeVP: mat4x4f,
  camHigh: vec4f,
  camLow: vec4f,
  // x: invDepthWidth, y: invDepthHeight, z: 0, w: 0
  viewportInfo: vec4f,
  // x: matSlot, y: pieceHighWater, z: maxPieces, w: maxIndices
  counts: vec4u,
  // x: passKind (0=MainOpaque, 1=PostOpaque, 2=Glass), y: historyValid (0/1), z: argWordOffset (0/5/10), w: 0
  mode: vec4u,
}

struct FracturePieceRenderMetaCull {
  // x: groupIndex, y: aliveFlag (0=retired, 1=alive), z: localPieceId, w: fractureLevel
  info: vec4u,
  exteriorColor: vec4f,
  interiorColor: vec4f,
}

struct FractureGroupFrameCull {
  linearWorld: mat4x4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
}

struct FracturePieceBoundsSpan {
  // xyz: piece local AABB min, w: bitcast<f32>(indexStart)
  minAndStart: vec4f,
  // xyz: piece local AABB max, w: bitcast<f32>((indexCount & 0x7fffffffu) | (isGlass << 31u))
  maxAndCount: vec4f,
}

@group(0) @binding(1) var<uniform> fc: FractureCullUniforms;
@group(0) @binding(2) var<storage, read> fracPieceMats: array<vec4f>;
@group(0) @binding(3) var<storage, read> fracPieceMeta: array<FracturePieceRenderMetaCull>;
@group(0) @binding(4) var<storage, read> fracGroupFrames: array<FractureGroupFrameCull>;
@group(0) @binding(5) var<storage, read> pieceBoundsSpan: array<FracturePieceBoundsSpan>;
@group(0) @binding(6) var<storage, read> srcIndices: array<u32>;
@group(0) @binding(7) var<storage, read_write> compactedIndices: array<u32>;
@group(0) @binding(8) var<storage, read_write> indirectArgs: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> piecePhase: array<u32>;

var<workgroup> wgSrcStart: u32;
var<workgroup> wgDstStart: u32;
var<workgroup> wgCopyCount: u32;

fn cullTransformPiecePt(matSlot: u32, pieceIdx: u32, p: vec3f) -> vec3f {
  let maxPieces = fc.counts.z;
  let base = (matSlot * maxPieces + pieceIdx) * 3u;
  let r0 = fracPieceMats[base];
  let r1 = fracPieceMats[base + 1u];
  let r2 = fracPieceMats[base + 2u];
  return vec3f(
    dot(r0.xyz, p) + r0.w,
    dot(r1.xyz, p) + r1.w,
    dot(r2.xyz, p) + r2.w
  );
}

@compute @workgroup_size(64)
fn cullAndCompactFracturePieces(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let pieceIdx = wid.x;
  if (lane == 0u) {
    wgSrcStart = 0u;
    wgDstStart = 0u;
    wgCopyCount = 0u;

    if (pieceIdx < fc.counts.y) {
      let pm = fracPieceMeta[pieceIdx];
      let bs = pieceBoundsSpan[pieceIdx];
      let rawCount = bitcast<u32>(bs.maxAndCount.w);
      let isGlass = (rawCount & 0x80000000u) != 0u;
      let indexCount = rawCount & 0x7fffffffu;
      let indexStart = bitcast<u32>(bs.minAndStart.w);
      let passKind = fc.mode.x;
      let eligible =
        pm.info.y != 0u &&
        indexCount > 0u &&
        ((passKind == 2u) == isGlass) &&
        (passKind != 1u || piecePhase[pieceIdx] == 1u);

      if (!eligible) {
        if (passKind == 0u) {
          piecePhase[pieceIdx] = 0u;
        }
      } else {
        let lo = bs.minAndStart.xyz;
        let hi = bs.maxAndCount.xyz;
        let grp = fracGroupFrames[pm.info.x];
        let relOrigin = translateHighLowRelativeToEye(
          grp.anchorHigh.xyz,
          grp.anchorLow.xyz,
          fc.camHigh.xyz,
          fc.camLow.xyz
        );

        var left = 1e30;
        var top = 1e30;
        var right = -1e30;
        var bottom = -1e30;
        var closest = 0.0;
        var outCodes = 63u;
        var crossesNear = false;

        for (var c = 0u; c < 8u; c++) {
          let cornerLocal = vec3f(
            select(lo.x, hi.x, (c & 1u) != 0u),
            select(lo.y, hi.y, (c & 2u) != 0u),
            select(lo.z, hi.z, (c & 4u) != 0u)
          );
          let moved = cullTransformPiecePt(fc.counts.x, pieceIdx, cornerLocal);
          let worldOffset = (grp.linearWorld * vec4f(moved, 0.0)).xyz;
          let clip = fc.relativeVP * vec4f(relOrigin + worldOffset, 1.0);
          let w = clip.w;
          var code = 0u;
          if (clip.x < -w) {
            code |= 1u;
          }
          if (clip.x > w) {
            code |= 2u;
          }
          if (clip.y < -w) {
            code |= 4u;
          }
          if (clip.y > w) {
            code |= 8u;
          }
          if (clip.z < 0.0) {
            code |= 16u;
          }
          if (clip.z > w) {
            code |= 32u;
          }
          outCodes &= code;
          if (w <= 0.0 || clip.z >= w) {
            crossesNear = true;
            continue;
          }
          let invW = 1.0 / w;
          let u = 0.5 + 0.5 * clip.x * invW;
          let v = 0.5 - 0.5 * clip.y * invW;
          left = min(left, u);
          right = max(right, u);
          top = min(top, v);
          bottom = max(bottom, v);
          closest = max(closest, clip.z * invW);
        }

        var emitPiece = false;
        if (passKind == 0u) {
          if (outCodes != 0u) {
            piecePhase[pieceIdx] = 0u;
          } else {
            let validRect = !crossesNear && left <= right && top <= bottom;
            var occluded = false;
            if (fc.mode.y != 0u && validRect) {
              let gx = fc.viewportInfo.x;
              let gy = fc.viewportInfo.y;
              let rect = vec4f(
                clamp(left - gx, 0.0, 1.0),
                clamp(top - gy, 0.0, 1.0),
                clamp(right + gx, 0.0, 1.0),
                clamp(bottom + gy, 0.0, 1.0)
              );
              let safeClosest = closest + max(1e-7, closest * 1e-5);
              occluded = fullyOccluded(rect, safeClosest);
            }
            if (occluded) {
              piecePhase[pieceIdx] = 1u;
            } else {
              piecePhase[pieceIdx] = 0u;
              emitPiece = true;
            }
          }
        } else if (outCodes == 0u) {
          if (crossesNear || left > right || top > bottom) {
            emitPiece = true;
          } else {
            let gx = fc.viewportInfo.x;
            let gy = fc.viewportInfo.y;
            let rect = vec4f(
              clamp(left - gx, 0.0, 1.0),
              clamp(top - gy, 0.0, 1.0),
              clamp(right + gx, 0.0, 1.0),
              clamp(bottom + gy, 0.0, 1.0)
            );
            let safeClosest = closest + max(1e-7, closest * 1e-5);
            emitPiece = !fullyOccluded(rect, safeClosest);
          }
        }

        if (emitPiece) {
          let dstBase = atomicAdd(&indirectArgs[fc.mode.z], indexCount);
          let maxIdx = fc.counts.w;
          if (dstBase < maxIdx) {
            wgSrcStart = indexStart;
            wgDstStart = dstBase;
            wgCopyCount = min(indexCount, maxIdx - dstBase);
          }
        }
      }
    }
  }
  workgroupBarrier();

  let copyCount = wgCopyCount;
  let srcBase = wgSrcStart;
  let dstBase = wgDstStart;
  var i = lane;
  while (i < copyCount) {
    compactedIndices[dstBase + i] = srcIndices[srcBase + i];
    i += 64u;
  }
}
