// Phase C3 Final-HZB frustum & occlusion culling + workgroup-compacted visibleIds for 262,144 GPU shatter shards.
// Prepended with translateHighLowRelativeToEye.wgsl, quaternion.wgsl, gpuShatterCommon.wgsl, and fullyOccluded.wgsl (binding 0 pyramid).
// Uses 3 storage buffers (<= 8 WebGPU 1.0 Core limit); writes indirectArgs[1] (shard instanceCount) without touching streamline args [4..7].

struct GpuShatterVisFrame {
  relativeVP: mat4x4f,
  camHigh: vec4f,
  camLow: vec4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
  // xyz: basisEast, w: invDepthWidth
  basisEastInvW: vec4f,
  // xyz: basisNorth, w: invDepthHeight
  basisNorthInvH: vec4f,
  // xyz: basisUp, w: reserved
  basisUpPad: vec4f,
  // x: maxShards, y: hzbEnabled (0/1), z: 0, w: 0
  counts: vec4u,
  templateMin: array<vec4f, 10>,
  templateMax: array<vec4f, 10>,
}

@group(0) @binding(1) var<uniform> vis: GpuShatterVisFrame;
@group(0) @binding(2) var<storage, read> visShards: array<ShatterShard>;
@group(0) @binding(3) var<storage, read_write> visVisibleIds: array<u32>;
@group(0) @binding(4) var<storage, read_write> visIndirectArgs: array<atomic<u32>>;

var<workgroup> wgShardMask: array<atomic<u32>, 2>;
var<workgroup> wgShardBase: u32;

fn shardBallotPrefix(mask0: u32, mask1: u32, lane: u32) -> u32 {
  if (lane < 32u) {
    let lowerMask = select(0u, (1u << lane) - 1u, lane > 0u);
    return countOneBits(mask0 & lowerMask);
  }
  let bit = lane - 32u;
  let lowerMask = select(0u, (1u << bit) - 1u, bit > 0u);
  return countOneBits(mask0) + countOneBits(mask1 & lowerMask);
}

@compute @workgroup_size(64)
fn cullShatterShards(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane < 2u) {
    atomicStore(&wgShardMask[lane], 0u);
  }
  workgroupBarrier();

  let idx = gid.x;
  var keep = false;

  if (idx < vis.counts.x) {
    let shard = visShards[idx];
    if (shard.posState.w >= 0.5) {
      let packedMeta = bitcast<u32>(shard.angVelMeta.w);
      let tmplId = (packedMeta & 0xffu) % 10u;
      let tMin = vis.templateMin[tmplId].xyz;
      let tMax = vis.templateMax[tmplId].xyz;
      let sc = shard.scaleTint.xyz;
      let localCenter = 0.5 * (tMin + tMax) * sc;
      let localHalf = 0.5 * (tMax - tMin) * abs(sc);

      let centerEnu = shard.posState.xyz + mzRotateByQuat(shard.quat, localCenter);
      let axEnu = mzRotateByQuat(shard.quat, vec3f(localHalf.x, 0.0, 0.0));
      let ayEnu = mzRotateByQuat(shard.quat, vec3f(0.0, localHalf.y, 0.0));
      let azEnu = mzRotateByQuat(shard.quat, vec3f(0.0, 0.0, localHalf.z));

      let east = vis.basisEastInvW.xyz;
      let north = vis.basisNorthInvH.xyz;
      let up = vis.basisUpPad.xyz;

      let worldCenter = east * centerEnu.x + north * centerEnu.y + up * centerEnu.z;
      let worldAx = east * axEnu.x + north * axEnu.y + up * axEnu.z;
      let worldAy = east * ayEnu.x + north * ayEnu.y + up * ayEnu.z;
      let worldAz = east * azEnu.x + north * azEnu.y + up * azEnu.z;

      let relOrigin = translateHighLowRelativeToEye(
        vis.anchorHigh.xyz,
        vis.anchorLow.xyz,
        vis.camHigh.xyz,
        vis.camLow.xyz
      );
      let cClip = vis.relativeVP * vec4f(relOrigin + worldCenter, 1.0);
      let dxClip = vis.relativeVP * vec4f(worldAx, 0.0);
      let dyClip = vis.relativeVP * vec4f(worldAy, 0.0);
      let dzClip = vis.relativeVP * vec4f(worldAz, 0.0);

      var left = 1e30;
      var top = 1e30;
      var right = -1e30;
      var bottom = -1e30;
      var closest = 0.0;
      var outCodes = 63u;
      var crossesNear = false;

      for (var corner = 0u; corner < 8u; corner++) {
        let sx = select(-1.0, 1.0, (corner & 1u) != 0u);
        let sy = select(-1.0, 1.0, (corner & 2u) != 0u);
        let sz = select(-1.0, 1.0, (corner & 4u) != 0u);
        let clip = cClip + dxClip * sx + dyClip * sy + dzClip * sz;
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

      if (outCodes == 0u) {
        if (crossesNear || vis.counts.y == 0u || left > right || top > bottom) {
          keep = true;
        } else {
          let gx = vis.basisEastInvW.w;
          let gy = vis.basisNorthInvH.w;
          let rect = vec4f(
            clamp(left - gx, 0.0, 1.0),
            clamp(top - gy, 0.0, 1.0),
            clamp(right + gx, 0.0, 1.0),
            clamp(bottom + gy, 0.0, 1.0)
          );
          let safeClosest = closest + max(1e-7, closest * 1e-5);
          keep = !fullyOccluded(rect, safeClosest);
        }
      }
    }
  }

  if (keep) {
    atomicOr(&wgShardMask[lane >> 5u], 1u << (lane & 31u));
  }
  workgroupBarrier();

  let m0 = atomicLoad(&wgShardMask[0u]);
  let m1 = atomicLoad(&wgShardMask[1u]);
  if (lane == 0u) {
    let wgTotal = countOneBits(m0) + countOneBits(m1);
    if (wgTotal > 0u) {
      wgShardBase = atomicAdd(&visIndirectArgs[1u], wgTotal);
    }
  }
  workgroupBarrier();

  if (keep) {
    let dst = wgShardBase + shardBallotPrefix(m0, m1, lane);
    if (dst < vis.counts.x) {
      visVisibleIds[dst] = idx;
    }
  }
}
