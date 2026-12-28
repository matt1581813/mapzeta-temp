// Double-buffered GPU per-node dynamic local AABB refit with three-state EMPTY / VALID / UNKNOWN propagation.
// Layout of dynNodeBounds (12 f32 = 48 B per slot):
//   - Slot dynSlotBase + 0: header [currParity (u32), prevParity (u32, 0xffffffff = invalid), nodeCount, ...]
//   - Slot s >= 1: bank 0 at [s*12 .. s*12+5], bank 1 at [s*12+6 .. s*12+11]
// Encoding per 6-float AABB:
//   - VALID:   lo <= hi (all axes)
//   - EMPTY:   (1, 1, 1, -1, -1, -1)  — confirmed empty child, safe to ignore in parent union
//   - UNKNOWN: (2, 2, 2, -2, -2, -2)  — geometry exists but bounds unproven; propagates to parent/root!
// Uses 6 storage buffers (<= 8 WebGPU 1.0 Core limit).

struct RefitParams {
  // x: jobCount, y: jobStart, z: transformTableBase, w: flags (bit0: edgeWidth2)
  info: vec4u,
  // x: sceneHierarchyBase, y: localCount, z: writeParity (0 or 1), w: reserved
  extra: vec4u,
}

@group(0) @binding(0) var<uniform> rp: RefitParams;
@group(0) @binding(1) var<storage, read> staticScene: array<u32>;
@group(0) @binding(2) var<storage, read> featureBounds: array<u32>;
@group(0) @binding(3) var<storage, read> featureStyleArena: array<u32>;
@group(0) @binding(4) var<storage, read> jobs: array<u32>;
@group(0) @binding(5) var<storage, read> leafEdges: array<u32>;
@group(0) @binding(6) var<storage, read_write> dynNodeBounds: array<f32>;

// mzOrderedU32ToFloat is prepended from render/gpu/shaderLibrary/featureTransformMath.wgsl.

fn sFloat(wordIdx: u32) -> f32 {
  return bitcast<f32>(staticScene[wordIdx]);
}

fn readEdgeLocalId(edgeIdx: u32, is16Bit: bool) -> u32 {
  if (is16Bit) {
    let packed = leafEdges[edgeIdx >> 1u];
    return (packed >> ((edgeIdx & 1u) * 16u)) & 0xffffu;
  }
  return leafEdges[edgeIdx];
}

fn writeAabb(dst: u32, lo: vec3f, hi: vec3f) {
  dynNodeBounds[dst] = lo.x;
  dynNodeBounds[dst + 1u] = lo.y;
  dynNodeBounds[dst + 2u] = lo.z;
  dynNodeBounds[dst + 3u] = hi.x;
  dynNodeBounds[dst + 4u] = hi.y;
  dynNodeBounds[dst + 5u] = hi.z;
}

fn writeEmptyAabb(dst: u32) {
  writeAabb(dst, vec3f(1.0), vec3f(-1.0));
}

fn writeUnknownAabb(dst: u32) {
  writeAabb(dst, vec3f(2.0), vec3f(-2.0));
}

fn isUnknownAabb(lo: vec3f, hi: vec3f) -> bool {
  return lo.x > 1.5 && hi.x < -1.5;
}

// Leaf refit: each job is 4 u32 [dstSlot, staticChildWordRel, edgeStart, edgeCount].
// Intersects [leafLo, leafHi] with unlocked CullBounds (at (localCount + localId) * 8) and transforms by M_f.
@compute @workgroup_size(64)
fn refitLeafNodeBounds(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= rp.info.x) {
    return;
  }
  let jBase = (rp.info.y + idx) * 4u;
  let dstSlot = jobs[jBase];
  let childWordAbs = rp.extra.x + jobs[jBase + 1u];
  let edgeStart = jobs[jBase + 2u];
  let edgeCount = jobs[jBase + 3u];
  let bankOff = (rp.extra.z & 1u) * 6u;
  let dst = dstSlot * 12u + bankOff;

  let bx = sFloat(childWordAbs + 4u);
  let by = sFloat(childWordAbs + 5u);
  let bz = sFloat(childWordAbs + 6u);
  let ex = sFloat(childWordAbs + 8u);
  let ey = sFloat(childWordAbs + 9u);
  let ez = sFloat(childWordAbs + 10u);
  if (ex < 0.0 || ey < 0.0 || ez < 0.0 || edgeCount == 0u) {
    writeUnknownAabb(dst);
    return;
  }

  let lo = vec3f(bx - ex, by - ey, bz - ez);
  let hi = vec3f(bx + ex, by + ey, bz + ez);
  let tableBase = rp.info.z;
  let parity = featureStyleArena[tableBase] & 1u;
  let localCount = rp.extra.y;
  let is16Bit = (rp.info.w & 1u) != 0u;

  var accLo = vec3f(1e30);
  var accHi = vec3f(-1e30);
  var anyValid = false;
  var anyUnknown = false;

  for (var k = 0u; k < edgeCount; k++) {
    let localId = readEdgeLocalId(edgeStart + k, is16Bit);
    if (localId >= localCount) {
      anyUnknown = true;
      continue;
    }
    var subLo = lo;
    var subHi = hi;
    // P0-8: Read unlocked CullBounds (second half of featureBounds buffer) instead of locked PivotBounds.
    let bBase = (localCount + localId) * 8u;
    if (featureBounds[bBase + 7u] != 0u) {
      let fMin = vec3f(
        mzOrderedU32ToFloat(featureBounds[bBase]),
        mzOrderedU32ToFloat(featureBounds[bBase + 1u]),
        mzOrderedU32ToFloat(featureBounds[bBase + 2u])
      );
      let fMax = vec3f(
        mzOrderedU32ToFloat(featureBounds[bBase + 3u]),
        mzOrderedU32ToFloat(featureBounds[bBase + 4u]),
        mzOrderedU32ToFloat(featureBounds[bBase + 5u])
      );
      let clippedLo = max(lo, fMin);
      let clippedHi = min(hi, fMax);
      subLo = select(lo, clippedLo, clippedLo <= clippedHi);
      subHi = select(hi, clippedHi, clippedLo <= clippedHi);
    }

    let mOff = tableBase + 4u + localId * 24u + parity * 12u;
    let r0 = vec4f(
      bitcast<f32>(featureStyleArena[mOff]),
      bitcast<f32>(featureStyleArena[mOff + 1u]),
      bitcast<f32>(featureStyleArena[mOff + 2u]),
      bitcast<f32>(featureStyleArena[mOff + 3u])
    );
    let r1 = vec4f(
      bitcast<f32>(featureStyleArena[mOff + 4u]),
      bitcast<f32>(featureStyleArena[mOff + 5u]),
      bitcast<f32>(featureStyleArena[mOff + 6u]),
      bitcast<f32>(featureStyleArena[mOff + 7u])
    );
    let r2 = vec4f(
      bitcast<f32>(featureStyleArena[mOff + 8u]),
      bitcast<f32>(featureStyleArena[mOff + 9u]),
      bitcast<f32>(featureStyleArena[mOff + 10u]),
      bitcast<f32>(featureStyleArena[mOff + 11u])
    );
    let c4 = vec4f(0.5 * (subLo + subHi), 1.0);
    let halfExt = 0.5 * (subHi - subLo);
    let tc = vec3f(dot(r0, c4), dot(r1, c4), dot(r2, c4));
    let te = vec3f(dot(abs(r0.xyz), halfExt), dot(abs(r1.xyz), halfExt), dot(abs(r2.xyz), halfExt));
    accLo = min(accLo, tc - te);
    accHi = max(accHi, tc + te);
    anyValid = true;
  }

  if (anyUnknown || !anyValid) {
    writeUnknownAabb(dst);
  } else {
    writeAabb(dst, accLo, accHi);
  }
}

// Bottom-up internal node refit: each job is 2 u32 [dstSlot, (childBaseSlot & 0x0fffffffu) | (validChildMask << 28u)].
// Propagates UNKNOWN if any active child is UNKNOWN so parents never under-bound unproven geometry.
@compute @workgroup_size(64)
fn refitInternalNodeBounds(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= rp.info.x) {
    return;
  }
  let jBase = (rp.info.y + idx) * 2u;
  let dstSlot = jobs[jBase];
  let rawChild = jobs[jBase + 1u];
  let childBaseSlot = rawChild & 0x0fffffffu;
  let validMask = (rawChild >> 28u) & 0xfu;
  let bankOff = (rp.extra.z & 1u) * 6u;
  let dst = dstSlot * 12u + bankOff;

  var accLo = vec3f(1e30);
  var accHi = vec3f(-1e30);
  var anyValid = false;
  var anyUnknown = false;
  for (var ch = 0u; ch < 4u; ch++) {
    if ((validMask & (1u << ch)) == 0u) {
      continue;
    }
    let cBase = (childBaseSlot + ch) * 12u + bankOff;
    let cLo = vec3f(dynNodeBounds[cBase], dynNodeBounds[cBase + 1u], dynNodeBounds[cBase + 2u]);
    let cHi = vec3f(dynNodeBounds[cBase + 3u], dynNodeBounds[cBase + 4u], dynNodeBounds[cBase + 5u]);
    if (isUnknownAabb(cLo, cHi)) {
      anyUnknown = true;
      break;
    }
    if (cLo.x <= cHi.x && cLo.y <= cHi.y && cLo.z <= cHi.z) {
      accLo = min(accLo, cLo);
      accHi = max(accHi, cHi);
      anyValid = true;
    }
  }

  if (anyUnknown) {
    writeUnknownAabb(dst);
  } else if (anyValid) {
    writeAabb(dst, accLo, accHi);
  } else {
    writeEmptyAabb(dst);
  }
}

// Resource-level dynamic root AABB refit: each job is 4 u32 [dstRootSlot, dynChildBaseSlot, resourceSlot, 0u].
// Checks actual active children in staticScene[nodeBase] and propagates UNKNOWN if any active root child is UNKNOWN.
@compute @workgroup_size(64)
fn refitResourceRootBounds(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= rp.info.x) {
    return;
  }
  let jBase = (rp.info.y + idx) * 4u;
  let dstRootSlot = jobs[jBase];
  let dynChildBaseSlot = jobs[jBase + 1u];
  let resSlot = jobs[jBase + 2u];
  let rBase = resSlot * 24u;
  let rootCount = staticScene[rBase + 4u];
  let nodeBaseAbs = rp.extra.x + staticScene[rBase + 5u];
  let rootsWordAbs = rp.extra.x + staticScene[rBase + 7u];
  let bankOff = (rp.extra.z & 1u) * 6u;
  let dst = dstRootSlot * 12u + bankOff;

  var accLo = vec3f(1e30);
  var accHi = vec3f(-1e30);
  var anyValid = false;
  var anyUnknown = false;
  for (var r = 0u; r < rootCount; r++) {
    let rootNode = staticScene[rootsWordAbs + r] & 0x0fffffffu;
    let nodeSlotBase = dynChildBaseSlot + rootNode * 4u;
    for (var ch = 0u; ch < 4u; ch++) {
      let staticChildFlags = staticScene[nodeBaseAbs + (rootNode * 4u + ch) * 16u + 12u] & 3u;
      if (staticChildFlags == 0u) {
        continue;
      }
      let cBase = (nodeSlotBase + ch) * 12u + bankOff;
      let cLo = vec3f(dynNodeBounds[cBase], dynNodeBounds[cBase + 1u], dynNodeBounds[cBase + 2u]);
      let cHi = vec3f(dynNodeBounds[cBase + 3u], dynNodeBounds[cBase + 4u], dynNodeBounds[cBase + 5u]);
      if (isUnknownAabb(cLo, cHi)) {
        anyUnknown = true;
        break;
      }
      if (cLo.x <= cHi.x && cLo.y <= cHi.y && cLo.z <= cHi.z) {
        accLo = min(accLo, cLo);
        accHi = max(accHi, cHi);
        anyValid = true;
      }
    }
    if (anyUnknown) {
      break;
    }
  }

  if (anyUnknown) {
    writeUnknownAabb(dst);
  } else if (anyValid) {
    writeAabb(dst, accLo, accHi);
  } else {
    writeEmptyAabb(dst);
  }
}
