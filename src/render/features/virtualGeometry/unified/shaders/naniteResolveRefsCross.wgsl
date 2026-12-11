// Resolve cross-bank reference vertices without aliasing the same buffer in one binding set.
// Task layout: vec4u(dstClusterWord, dstLocalV, srcClusterWord, srcLocalV).
@group(0) @binding(0) var<storage, read> refTasks: array<vec4u>;
@group(0) @binding(1) var<storage, read> srcBank: array<u32>;
@group(0) @binding(2) var<storage, read_write> dstBank: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> overflowCounter: array<atomic<u32>, 1>;

fn readBitsSrc(baseWord: u32, bitOffset: u32, bitWidth: u32) -> u32 {
  if (bitWidth == 0u) {
    return 0u;
  }
  let wordIdx = baseWord + (bitOffset >> 5u);
  let shift = bitOffset & 31u;
  let mask = (1u << bitWidth) - 1u;
  var val = srcBank[wordIdx] >> shift;
  if (shift + bitWidth > 32u) {
    val |= srcBank[wordIdx + 1u] << (32u - shift);
  }
  return val & mask;
}

fn writeBitsDst(baseWord: u32, bitOffset: u32, bitWidth: u32, rawValue: u32) {
  if (bitWidth == 0u) {
    return;
  }
  let mask = (1u << bitWidth) - 1u;
  let value = rawValue & mask;
  let wordIdx = baseWord + (bitOffset >> 5u);
  let shift = bitOffset & 31u;
  atomicOr(&dstBank[wordIdx], value << shift);
  if (shift + bitWidth > 32u) {
    atomicOr(&dstBank[wordIdx + 1u], value >> (32u - shift));
  }
}

fn unpackQSrc(baseWord: u32, localV: u32, posBitsPacked: u32) -> vec3i {
  let bx = posBitsPacked & 0x1fu;
  let by = (posBitsPacked >> 5u) & 0x1fu;
  let bz = (posBitsPacked >> 10u) & 0x1fu;
  let sumBits = (posBitsPacked >> 15u) & 0x3fu;
  let bitBase = localV * sumBits;
  let qx = readBitsSrc(baseWord, bitBase, bx);
  let qy = readBitsSrc(baseWord, bitBase + bx, by);
  let qz = readBitsSrc(baseWord, bitBase + bx + by, bz);
  return vec3i(i32(qx), i32(qy), i32(qz));
}

fn writeQDst(baseWord: u32, localV: u32, posBitsPacked: u32, q: vec3u) {
  let bx = posBitsPacked & 0x1fu;
  let by = (posBitsPacked >> 5u) & 0x1fu;
  let bz = (posBitsPacked >> 10u) & 0x1fu;
  let sumBits = (posBitsPacked >> 15u) & 0x3fu;
  let bitBase = localV * sumBits;
  writeBitsDst(baseWord, bitBase, bx, q.x);
  writeBitsDst(baseWord, bitBase + bx, by, q.y);
  writeBitsDst(baseWord, bitBase + bx + by, bz, q.z);
}

@compute @workgroup_size(64)
fn resolveCrossBank(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let taskIdx = (group.y * numGroups.x + group.x) * 64u + lane;
  if (taskIdx >= arrayLength(&refTasks)) {
    return;
  }
  let task = refTasks[taskIdx];
  let dstWord = task.x;
  let dstV = task.y;
  let srcWord = task.z;
  let srcV = task.w;

  let srcHdr = srcBank[srcWord];
  let dstHdr = atomicLoad(&dstBank[dstWord]);
  let srcF32 = ((srcHdr >> 17u) & 1u) != 0u;
  let dstF32 = ((dstHdr >> 17u) & 1u) != 0u;
  let srcScaleBits = srcBank[srcWord + 4u];
  let dstScaleBits = atomicLoad(&dstBank[dstWord + 4u]);
  let srcPosBits = srcBank[srcWord + 5u];
  let dstPosBits = atomicLoad(&dstBank[dstWord + 5u]);

  if (!srcF32 && !dstF32 && srcScaleBits == dstScaleBits) {
    let srcOrigin = vec3i(bitcast<i32>(srcBank[srcWord + 1u]), bitcast<i32>(srcBank[srcWord + 2u]), bitcast<i32>(srcBank[srcWord + 3u]));
    let dstOrigin = vec3i(
      bitcast<i32>(atomicLoad(&dstBank[dstWord + 1u])),
      bitcast<i32>(atomicLoad(&dstBank[dstWord + 2u])),
      bitcast<i32>(atomicLoad(&dstBank[dstWord + 3u]))
    );
    let srcQ = unpackQSrc(srcWord + 8u, srcV, srcPosBits);
    var dstQ = (srcOrigin - dstOrigin) + srcQ;
    let dstLimit = vec3u(
      1u << (dstPosBits & 0x1fu),
      1u << ((dstPosBits >> 5u) & 0x1fu),
      1u << ((dstPosBits >> 10u) & 0x1fu)
    );
    if (any(vec3u(dstQ) >= dstLimit)) {
      atomicAdd(&overflowCounter[0], 1u);
      dstQ = clamp(dstQ, vec3i(0), vec3i(dstLimit) - vec3i(1));
    }
    writeQDst(dstWord + 8u, dstV, dstPosBits, vec3u(dstQ));
  } else {
    var worldPos = vec3f(0.0);
    if (!srcF32) {
      let srcOrigin = vec3i(bitcast<i32>(srcBank[srcWord + 1u]), bitcast<i32>(srcBank[srcWord + 2u]), bitcast<i32>(srcBank[srcWord + 3u]));
      let srcScale = bitcast<f32>(srcScaleBits);
      let srcQ = unpackQSrc(srcWord + 8u, srcV, srcPosBits);
      worldPos = vec3f(srcOrigin + srcQ) * srcScale;
    } else {
      let srcPos = srcWord + 8u + srcV * 3u;
      worldPos = vec3f(
        bitcast<f32>(srcBank[srcPos]),
        bitcast<f32>(srcBank[srcPos + 1u]),
        bitcast<f32>(srcBank[srcPos + 2u])
      );
    }
    if (dstF32) {
      let dstPos = dstWord + 8u + dstV * 3u;
      atomicStore(&dstBank[dstPos], bitcast<u32>(worldPos.x));
      atomicStore(&dstBank[dstPos + 1u], bitcast<u32>(worldPos.y));
      atomicStore(&dstBank[dstPos + 2u], bitcast<u32>(worldPos.z));
    } else {
      let dstOrigin = vec3i(
        bitcast<i32>(atomicLoad(&dstBank[dstWord + 1u])),
        bitcast<i32>(atomicLoad(&dstBank[dstWord + 2u])),
        bitcast<i32>(atomicLoad(&dstBank[dstWord + 3u]))
      );
      let dstScale = bitcast<f32>(dstScaleBits);
      var dstQ = vec3i(round(worldPos / dstScale)) - dstOrigin;
      let dstLimit = vec3u(
        1u << (dstPosBits & 0x1fu),
        1u << ((dstPosBits >> 5u) & 0x1fu),
        1u << ((dstPosBits >> 10u) & 0x1fu)
      );
      if (any(vec3u(dstQ) >= dstLimit)) {
        atomicAdd(&overflowCounter[0], 1u);
        dstQ = clamp(dstQ, vec3i(0), vec3i(dstLimit) - vec3i(1));
      }
      writeQDst(dstWord + 8u, dstV, dstPosBits, vec3u(dstQ));
    }
  }

  let srcNormalOffset = srcBank[srcWord + 6u];
  let dstNormalOffset = atomicLoad(&dstBank[dstWord + 6u]);
  let srcNormBits = (srcHdr >> 20u) & 0x1fu;
  let dstNormBits = (dstHdr >> 20u) & 0x1fu;
  if (dstNormBits > 0u && srcNormBits > 0u) {
    let srcBitBase = srcV * srcNormBits * 2u;
    var dstNx = readBitsSrc(srcWord + srcNormalOffset, srcBitBase, srcNormBits);
    var dstNy = readBitsSrc(srcWord + srcNormalOffset, srcBitBase + srcNormBits, srcNormBits);
    if (srcNormBits != dstNormBits) {
      let srcMask = (1u << srcNormBits) - 1u;
      let dstMask = (1u << dstNormBits) - 1u;
      let remap = f32(dstMask) / f32(srcMask);
      dstNx = min(u32(round(f32(dstNx) * remap)), dstMask);
      dstNy = min(u32(round(f32(dstNy) * remap)), dstMask);
    }
    let dstBitBase = dstV * dstNormBits * 2u;
    writeBitsDst(dstWord + dstNormalOffset, dstBitBase, dstNormBits, dstNx);
    writeBitsDst(dstWord + dstNormalOffset, dstBitBase + dstNormBits, dstNormBits, dstNy);
  }
}
