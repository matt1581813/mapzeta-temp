// GPU-driven per-node dynamic local AABB refit for transformed/exploded Nanite hierarchies (WebGPU 1.0 Core).
// Runs only on frames where per-feature matrices change or new fine resources mount (0 ms on stationary frames).
// Uses 6 storage buffers (<= 8 WebGPU 1.0 Core limit).

struct RefitParams {
  // x: jobCount, y: jobStart, z: transformTableBase, w: flags (bit0: edgeWidth2)
  info: vec4u,
  // x: sceneHierarchyBase, y: localCount, z: reserved, w: reserved
  extra: vec4u,
}

@group(0) @binding(0) var<uniform> rp: RefitParams;
@group(0) @binding(1) var<storage, read> staticScene: array<u32>;
@group(0) @binding(2) var<storage, read> featureBounds: array<u32>;
@group(0) @binding(3) var<storage, read> featureStyleArena: array<u32>;
@group(0) @binding(4) var<storage, read> jobs: array<u32>;
@group(0) @binding(5) var<storage, read> leafEdges: array<u32>;
@group(0) @binding(6) var<storage, read_write> dynNodeBounds: array<f32>;

fn orderedU32ToFloat(o: u32) -> f32 {
  let u = select(~o, o & 0x7fffffffu, (o & 0x80000000u) != 0u);
  return bitcast<f32>(u);
}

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

// Leaf refit: each job is 4 u32 [dstSlot, staticChildWordRel, edgeStart, edgeCount].
// Transforms tight intersection ([leafLo, leafHi] ∩ featureBounds[f]) by exact 3x4 feature matrix M_f.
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

  let bx = sFloat(childWordAbs + 4u);
  let by = sFloat(childWordAbs + 5u);
  let bz = sFloat(childWordAbs + 6u);
  let ex = sFloat(childWordAbs + 8u);
  let ey = sFloat(childWordAbs + 9u);
  let ez = sFloat(childWordAbs + 10u);
  if (ex < 0.0 || ey < 0.0 || ez < 0.0) {
    let dst = dstSlot * 6u;
    dynNodeBounds[dst] = 1.0;
    dynNodeBounds[dst + 1u] = 1.0;
    dynNodeBounds[dst + 2u] = 1.0;
    dynNodeBounds[dst + 3u] = -1.0;
    dynNodeBounds[dst + 4u] = -1.0;
    dynNodeBounds[dst + 5u] = -1.0;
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

  for (var k = 0u; k < edgeCount; k++) {
    let localId = readEdgeLocalId(edgeStart + k, is16Bit);
    if (localId >= localCount) {
      continue;
    }
    var subLo = lo;
    var subHi = hi;
    let bBase = localId * 8u;
    if (featureBounds[bBase + 7u] != 0u) {
      let fMin = vec3f(
        orderedU32ToFloat(featureBounds[bBase]),
        orderedU32ToFloat(featureBounds[bBase + 1u]),
        orderedU32ToFloat(featureBounds[bBase + 2u])
      );
      let fMax = vec3f(
        orderedU32ToFloat(featureBounds[bBase + 3u]),
        orderedU32ToFloat(featureBounds[bBase + 4u]),
        orderedU32ToFloat(featureBounds[bBase + 5u])
      );
      let clippedLo = max(lo, fMin);
      let clippedHi = min(hi, fMax);
      // Conservative per-axis fallback if quantization rounding ever causes a degenerate sliver.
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

  let dst = dstSlot * 6u;
  if (anyValid) {
    dynNodeBounds[dst] = accLo.x;
    dynNodeBounds[dst + 1u] = accLo.y;
    dynNodeBounds[dst + 2u] = accLo.z;
    dynNodeBounds[dst + 3u] = accHi.x;
    dynNodeBounds[dst + 4u] = accHi.y;
    dynNodeBounds[dst + 5u] = accHi.z;
  } else {
    dynNodeBounds[dst] = lo.x;
    dynNodeBounds[dst + 1u] = lo.y;
    dynNodeBounds[dst + 2u] = lo.z;
    dynNodeBounds[dst + 3u] = hi.x;
    dynNodeBounds[dst + 4u] = hi.y;
    dynNodeBounds[dst + 5u] = hi.z;
  }
}

// Bottom-up internal node refit: each job is 2 u32 [dstSlot, (childBaseSlot & 0x0fffffffu) | (validChildMask << 28u)].
// Dispatched level-by-level from deepest internal level up to root (maxDepth <= 5 on China Zun).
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

  var accLo = vec3f(1e30);
  var accHi = vec3f(-1e30);
  var anyValid = false;
  for (var ch = 0u; ch < 4u; ch++) {
    if ((validMask & (1u << ch)) == 0u) {
      continue;
    }
    let cBase = (childBaseSlot + ch) * 6u;
    let cLo = vec3f(dynNodeBounds[cBase], dynNodeBounds[cBase + 1u], dynNodeBounds[cBase + 2u]);
    let cHi = vec3f(dynNodeBounds[cBase + 3u], dynNodeBounds[cBase + 4u], dynNodeBounds[cBase + 5u]);
    if (cLo.x <= cHi.x && cLo.y <= cHi.y && cLo.z <= cHi.z) {
      accLo = min(accLo, cLo);
      accHi = max(accHi, cHi);
      anyValid = true;
    }
  }

  let dst = dstSlot * 6u;
  if (anyValid) {
    dynNodeBounds[dst] = accLo.x;
    dynNodeBounds[dst + 1u] = accLo.y;
    dynNodeBounds[dst + 2u] = accLo.z;
    dynNodeBounds[dst + 3u] = accHi.x;
    dynNodeBounds[dst + 4u] = accHi.y;
    dynNodeBounds[dst + 5u] = accHi.z;
  } else {
    dynNodeBounds[dst] = 1.0;
    dynNodeBounds[dst + 1u] = 1.0;
    dynNodeBounds[dst + 2u] = 1.0;
    dynNodeBounds[dst + 3u] = -1.0;
    dynNodeBounds[dst + 4u] = -1.0;
    dynNodeBounds[dst + 5u] = -1.0;
  }
}

// Resource-level dynamic root AABB refit: each job is 4 u32 [dstRootSlot, dynSlotBase, rootsWordRel, rootCount].
// Unions all valid refitted child slots across the resource's actual rootsBase list into its trailing root slot
// (dynSlotBase + nodeCount * 4) so naniteInstanceCull can cull displaced instances without assuming root == 0.
@compute @workgroup_size(64)
fn refitResourceRootBounds(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= rp.info.x) {
    return;
  }
  let jBase = (rp.info.y + idx) * 4u;
  let dstRootSlot = jobs[jBase];
  let dynSlotBase = jobs[jBase + 1u];
  let rootsWordAbs = rp.extra.x + jobs[jBase + 2u];
  let rootCount = jobs[jBase + 3u];

  var accLo = vec3f(1e30);
  var accHi = vec3f(-1e30);
  var anyValid = false;
  for (var r = 0u; r < rootCount; r++) {
    let rootNode = staticScene[rootsWordAbs + r] & 0x0fffffffu;
    let nodeSlotBase = dynSlotBase + rootNode * 4u;
    for (var ch = 0u; ch < 4u; ch++) {
      let cBase = (nodeSlotBase + ch) * 6u;
      let cLo = vec3f(dynNodeBounds[cBase], dynNodeBounds[cBase + 1u], dynNodeBounds[cBase + 2u]);
      let cHi = vec3f(dynNodeBounds[cBase + 3u], dynNodeBounds[cBase + 4u], dynNodeBounds[cBase + 5u]);
      if (cLo.x <= cHi.x && cLo.y <= cHi.y && cLo.z <= cHi.z) {
        accLo = min(accLo, cLo);
        accHi = max(accHi, cHi);
        anyValid = true;
      }
    }
  }

  let dst = dstRootSlot * 6u;
  if (anyValid) {
    dynNodeBounds[dst] = accLo.x;
    dynNodeBounds[dst + 1u] = accLo.y;
    dynNodeBounds[dst + 2u] = accLo.z;
    dynNodeBounds[dst + 3u] = accHi.x;
    dynNodeBounds[dst + 4u] = accHi.y;
    dynNodeBounds[dst + 5u] = accHi.z;
  } else {
    dynNodeBounds[dst] = 1.0;
    dynNodeBounds[dst + 1u] = 1.0;
    dynNodeBounds[dst + 2u] = 1.0;
    dynNodeBounds[dst + 3u] = -1.0;
    dynNodeBounds[dst + 4u] = -1.0;
    dynNodeBounds[dst + 5u] = -1.0;
  }
}
