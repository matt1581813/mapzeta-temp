// Instance-level frustum + Two-Pass Reverse-Z HZB culling & root node seeding (WebGPU 1.0 Core).
// Prepended with translateHighLowRelativeToEye.wgsl and naniteHzbSample.wgsl (which uses binding 7 pyramid).
struct CullFrame {
  baseCamHighNear: vec4f,
  baseCamLowScale: vec4f,
  forwardBudget: vec4f,
  planes: array<vec4f, 6>,
  hzbRelativeVP: mat4x4f,
  hzbCamHigh: vec4f,
  hzbCamLow: vec4f,
  currRelativeVP: mat4x4f,
  currCamHigh: vec4f,
  currCamLow: vec4f,
  // x: activeInstanceCount, y: totalBins, z: maxBins, w: maxVisible
  counts0: vec4u,
  // x: maxNodes, y: maxCandidates, z: maxOccInstances, w: maxWgDim
  counts1: vec4u,
  // x: hierarchyBaseWord, y: transformStride, z: hzbTransformOffset, w: flags
  sceneBases: vec4u,
  // x: requestBaseWord, y: prevHistBaseWord, z: currHistBaseWord, w: glassAcceptedWord
  stateBases: vec4u,
  // x: mainCandWord, y: postCandWord, z: occNodesWord, w: occInstsWord (0-based in WorkArena.data)
  arenaOffsets: vec4u,
  // x: acceptedWord, y: glassCandWord (0-based in WorkArena.data), z: maxVisInstances, w: hzbMaxMip
  arenaOffsets2: vec4u,
  hzbDims: array<vec4u, 4>,
  // x: outlineRefsWord, y: maxOutlineClusters, z: fallbackExpandMeters (f32 bits), w: reserved
  outlineInfo: vec4u,
  // xyz: explodeOrigin - baseCam (meters), w: layerHeightScale
  explodeOrigin: vec4f,
  // xyz: explodeUp (unit), w: progress [0..1]
  explodeUp: vec4f,
  // x: radiusMeters, y: spinRadians, z: targetScale, w: manualExpandMeters
  explodeSpec: vec4f,
  // x: flags (bit0=explodeEnabled), y: mode (0=radial,1=layered,2=spiral), z/w: reserved
  explodeFlags: vec4u,
}

struct VisibleInstances {
  header: array<atomic<u32>, 16>,
  data: array<u32>,
}

struct NodeQueueOut {
  header: array<atomic<u32>, 400>,
  data: array<u32>,
}

struct WorkArena {
  header: array<atomic<u32>, 32>,
  data: array<u32>,
}

@group(0) @binding(0) var<uniform> cf: CullFrame;
@group(0) @binding(1) var<storage, read> instanceCulls: array<u32>;
@group(0) @binding(2) var<storage, read> staticScene: array<u32>;
@group(0) @binding(3) var<storage, read> transforms: array<mat4x4f>;
@group(0) @binding(4) var<storage, read_write> visibleInstances: VisibleInstances;
@group(0) @binding(5) var<storage, read_write> outNodeQueue: NodeQueueOut;
@group(0) @binding(6) var<storage, read_write> workArena: WorkArena;
@group(0) @binding(7) var pyramid: texture_2d<f32>;
@group(0) @binding(8) var<storage, read> dynNodeBounds: array<f32>;

var<workgroup> wgVisMask: array<atomic<u32>, 2>;
var<workgroup> wgOccMask: array<atomic<u32>, 2>;
var<workgroup> wgRootMask: array<atomic<u32>, 2>;
var<workgroup> wgRootCount: array<u32, 64>;
var<workgroup> wgVisBase: u32;
var<workgroup> wgOccBase: u32;
var<workgroup> wgRootBase: u32;

fn cFloat(wordIdx: u32) -> f32 {
  return bitcast<f32>(instanceCulls[wordIdx]);
}

fn sFloat(wordIdx: u32) -> f32 {
  return bitcast<f32>(staticScene[wordIdx]);
}

fn ballotPrefix64(mask0: u32, mask1: u32, lane: u32) -> u32 {
  let c0 = countOneBits(mask0);
  let bit = lane & 31u;
  let below = select(0u, (1u << bit) - 1u, bit != 0u);
  if (lane < 32u) {
    return countOneBits(mask0 & below);
  }
  return c0 + countOneBits(mask1 & below);
}

fn hasMaskBit(mask0: u32, mask1: u32, lane: u32) -> bool {
  if (lane < 32u) {
    return (mask0 & (1u << lane)) != 0u;
  }
  return (mask1 & (1u << (lane - 32u))) != 0u;
}

fn updateQueueDispatchArgs(newEnd: u32) {
  if (newEnd == 0u) {
    return;
  }
  let budget = bitcast<u32>(cf.forwardBudget.w);
  let groups = min(newEnd, max(budget, (newEnd + 15u) >> 4u));
  let maxWg = cf.counts1.w;
  let wx = min(groups, maxWg);
  let wy = (groups + wx - 1u) / wx;
  atomicMax(&outNodeQueue.header[0u], wx);
  atomicMax(&outNodeQueue.header[1u], wy);
}

fn writeVisibleInstance(
  visIdx: u32,
  iBase: u32,
  anchorHigh: vec3f,
  anchorLow: vec3f,
  currOrigin: vec4f,
  currMat: mat4x4f,
  hzbOrigin: vec4f,
  hzbMat: mat4x4f
) {
  let relAnchor = (anchorHigh - cf.baseCamHighNear.xyz) + (anchorLow - cf.baseCamLowScale.xyz);
  let outBase = visIdx * 52u;
  for (var a = 0u; a < 4u; a++) {
    visibleInstances.data[outBase + a] = bitcast<u32>(currOrigin[a]);
    visibleInstances.data[outBase + 4u + a] = bitcast<u32>(currMat[0][a]);
    visibleInstances.data[outBase + 8u + a] = bitcast<u32>(currMat[1][a]);
    visibleInstances.data[outBase + 12u + a] = bitcast<u32>(currMat[2][a]);
    visibleInstances.data[outBase + 16u + a] = bitcast<u32>(hzbOrigin[a]);
    visibleInstances.data[outBase + 20u + a] = bitcast<u32>(hzbMat[0][a]);
    visibleInstances.data[outBase + 24u + a] = bitcast<u32>(hzbMat[1][a]);
    visibleInstances.data[outBase + 28u + a] = bitcast<u32>(hzbMat[2][a]);
  }
  visibleInstances.data[outBase + 32u] = bitcast<u32>(relAnchor.x);
  visibleInstances.data[outBase + 33u] = bitcast<u32>(relAnchor.y);
  visibleInstances.data[outBase + 34u] = bitcast<u32>(relAnchor.z);
  visibleInstances.data[outBase + 35u] = instanceCulls[iBase + 3u];
  visibleInstances.data[outBase + 36u] = instanceCulls[iBase + 8u];
  visibleInstances.data[outBase + 37u] = instanceCulls[iBase + 9u];
  visibleInstances.data[outBase + 38u] = instanceCulls[iBase + 10u];
  visibleInstances.data[outBase + 39u] = instanceCulls[iBase + 7u];
  visibleInstances.data[outBase + 40u] = instanceCulls[iBase + 12u];
  visibleInstances.data[outBase + 41u] = instanceCulls[iBase + 13u];
  visibleInstances.data[outBase + 42u] = instanceCulls[iBase + 14u];
  visibleInstances.data[outBase + 43u] = instanceCulls[iBase + 20u];
  visibleInstances.data[outBase + 44u] = instanceCulls[iBase + 16u];
  visibleInstances.data[outBase + 45u] = instanceCulls[iBase + 17u];
  visibleInstances.data[outBase + 46u] = instanceCulls[iBase + 18u];
  visibleInstances.data[outBase + 47u] = instanceCulls[iBase + 11u];
  visibleInstances.data[outBase + 48u] = instanceCulls[iBase + 15u];
  visibleInstances.data[outBase + 49u] = instanceCulls[iBase + 19u];
  visibleInstances.data[outBase + 50u] = instanceCulls[iBase + 22u];
  visibleInstances.data[outBase + 51u] = instanceCulls[iBase + 23u];
}

fn commitRoots(
  vMask0: u32,
  vMask1: u32,
  visBase: u32,
  maxVisInst: u32,
  rMask0: u32,
  rMask1: u32
) {
  let vTotal = countOneBits(vMask0) + countOneBits(vMask1);
  let availVis = select(0u, min(vTotal, maxVisInst - visBase), visBase < maxVisInst);
  var rootTotal = 0u;
  var m0 = rMask0;
  while (m0 != 0u) {
    let b = countTrailingZeros(m0);
    m0 &= m0 - 1u;
    if (hasMaskBit(vMask0, vMask1, b) && ballotPrefix64(vMask0, vMask1, b) >= availVis) {
      wgRootCount[b] = 0u;
    } else {
      let c = wgRootCount[b];
      wgRootCount[b] = rootTotal;
      rootTotal += c;
    }
  }
  var m1 = rMask1;
  while (m1 != 0u) {
    let b = 32u + countTrailingZeros(m1);
    m1 &= m1 - 1u;
    if (hasMaskBit(vMask0, vMask1, b) && ballotPrefix64(vMask0, vMask1, b) >= availVis) {
      wgRootCount[b] = 0u;
    } else {
      let c = wgRootCount[b];
      wgRootCount[b] = rootTotal;
      rootTotal += c;
    }
  }
  if (rootTotal > 0u) {
    let maxNodes = cf.counts1.x;
    let dstBase = atomicAdd(&outNodeQueue.header[3u], rootTotal);
    wgRootBase = dstBase;
    let clampedEnd = min(dstBase + rootTotal, maxNodes);
    if (dstBase + rootTotal > maxNodes) {
      atomicAdd(&outNodeQueue.header[4u], dstBase + rootTotal - maxNodes);
    }
    if (clampedEnd > dstBase) {
      updateQueueDispatchArgs(clampedEnd);
    }
  }
}

@compute @workgroup_size(64)
fn cullInstancesMain(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane < 2u) {
    atomicStore(&wgVisMask[lane], 0u);
    atomicStore(&wgOccMask[lane], 0u);
    atomicStore(&wgRootMask[lane], 0u);
  }
  wgRootCount[lane] = 0u;
  workgroupBarrier();

  let activeIdx = (wid.y * numGroups.x + wid.x) * 64u + lane;
  var emitVis = false;
  var emitOcc = false;
  var iBase = 0u;
  var rBase = 0u;
  var tSlot = 0u;
  var anchorHigh = vec3f(0.0);
  var anchorLow = vec3f(0.0);
  var currOrigin = vec4f(0.0);
  var currMat = mat4x4f();
  var hzbOrigin = vec4f(0.0);
  var hzbMat = mat4x4f();
  var hzbComputed = false;
  var rootCount = 0u;

  if (activeIdx < cf.counts0.x) {
    iBase = activeIdx * 24u;
    let flags = instanceCulls[iBase + 22u];
    let isBlend = (flags & 4u) != 0u;
    let isAlphaZero = (flags & 8u) != 0u;
    let isMixed = (flags & 16u) != 0u;
    let hasOutline = (flags & 32u) != 0u;
    let hasFeatureTransform = (flags & 128u) != 0u;
    let hasExplodeTransform = (flags & 256u) != 0u;
    let skipInst = (!isMixed && !hasOutline) && (isAlphaZero || (isBlend && (cf.sceneBases.w & 4u) == 0u));
    if (!skipInst) {
      let resSlot = instanceCulls[iBase + 11u];
      rBase = resSlot * 24u;
      var bMin = vec3f(sFloat(rBase + 16u), sFloat(rBase + 17u), sFloat(rBase + 18u));
      var bMax = vec3f(sFloat(rBase + 19u), sFloat(rBase + 20u), sFloat(rBase + 21u));
      let allowDynRoot = hasFeatureTransform && (flags & 512u) != 0u;
      let r15Tag = staticScene[rBase + 15u];
      var hasDynRootBox = false;
      if (allowDynRoot && (r15Tag & 0x80000000u) != 0u) {
        let rootDynSlot = (r15Tag & 0x7fffffffu) + staticScene[rBase] * 4u;
        let dBase = rootDynSlot * 6u;
        let dl = vec3f(dynNodeBounds[dBase], dynNodeBounds[dBase + 1u], dynNodeBounds[dBase + 2u]);
        let dh = vec3f(dynNodeBounds[dBase + 3u], dynNodeBounds[dBase + 4u], dynNodeBounds[dBase + 5u]);
        if (dl.x <= dh.x && dl.y <= dh.y && dl.z <= dh.z) {
          bMin = dl;
          bMax = dh;
          hasDynRootBox = true;
        }
      }
      anchorHigh = vec3f(cFloat(iBase), cFloat(iBase + 1u), cFloat(iBase + 2u));
      anchorLow = vec3f(cFloat(iBase + 4u), cFloat(iBase + 5u), cFloat(iBase + 6u));
      tSlot = instanceCulls[iBase + 21u];

      currOrigin = cf.currRelativeVP * vec4f(
        translateHighLowRelativeToEye(anchorHigh, anchorLow, cf.currCamHigh.xyz, cf.currCamLow.xyz),
        1.0
      );
      currMat = transforms[tSlot];
      let explodeOn = hasFeatureTransform && hasExplodeTransform && (cf.explodeFlags.x & 1u) != 0u && cf.explodeUp.w > 1e-5;
      let dynBoundsPrevSame = (cf.explodeFlags.x & 2u) != 0u;
      let customUnboundedFallback = hasFeatureTransform && !explodeOn && (cf.explodeFlags.x & 4u) != 0u;
      var frustumRes = vec2u(0u, 0u);
      var relAnchorInst = vec3f(0.0);
      var rotCol0Inst = vec3f(0.0);
      var rotCol1Inst = vec3f(0.0);
      var rotCol2Inst = vec3f(0.0);
      if (hasDynRootBox) {
        frustumRes = testBoxClipAndHzb(bMin, bMax, currOrigin, currMat[0], currMat[1], currMat[2], false, true);
      } else if (explodeOn) {
        relAnchorInst = (anchorHigh - cf.baseCamHighNear.xyz) + (anchorLow - cf.baseCamLowScale.xyz);
        rotCol0Inst = vec3f(cFloat(iBase + 8u), cFloat(iBase + 9u), cFloat(iBase + 10u));
        rotCol1Inst = vec3f(cFloat(iBase + 12u), cFloat(iBase + 13u), cFloat(iBase + 14u));
        rotCol2Inst = vec3f(cFloat(iBase + 16u), cFloat(iBase + 17u), cFloat(iBase + 18u));
        let currShift = translateHighLowRelativeToEye(
          cf.baseCamHighNear.xyz,
          cf.baseCamLowScale.xyz,
          cf.currCamHigh.xyz,
          cf.currCamLow.xyz
        );
        frustumRes = testExplodedBoxClipAndHzb(
          bMin,
          bMax,
          bMin,
          bMax,
          relAnchorInst,
          rotCol0Inst,
          rotCol1Inst,
          rotCol2Inst,
          currShift,
          cf.currRelativeVP,
          cf.explodeOrigin,
          cf.explodeUp,
          cf.explodeSpec,
          cf.explodeFlags,
          false,
          true
        );
      } else if (!customUnboundedFallback) {
        if (hasFeatureTransform && all(bMin <= bMax)) {
          let minScale = max(cFloat(iBase + 7u), 1e-6);
          let manualExpand = max(cf.explodeSpec.w, bitcast<f32>(cf.outlineInfo.z)) / minScale;
          bMin -= vec3f(manualExpand);
          bMax += vec3f(manualExpand);
        }
        frustumRes = testBoxClipAndHzb(bMin, bMax, currOrigin, currMat[0], currMat[1], currMat[2], false, true);
      }
      if (frustumRes.x == 0u) {
        let historyValid = (cf.sceneBases.w & 2u) != 0u;
        var occluded = false;
        if (historyValid && !isBlend && !isMixed && !hasOutline) {
          if (!hasFeatureTransform || (hasDynRootBox && dynBoundsPrevSame)) {
            hzbOrigin = cf.hzbRelativeVP * vec4f(
              translateHighLowRelativeToEye(anchorHigh, anchorLow, cf.hzbCamHigh.xyz, cf.hzbCamLow.xyz),
              1.0
            );
            hzbMat = transforms[cf.sceneBases.z + tSlot];
            hzbComputed = true;
            let hzbRes = testBoxClipAndHzb(bMin, bMax, hzbOrigin, hzbMat[0], hzbMat[1], hzbMat[2], true, true);
            occluded = hzbRes.x != 0u || hzbRes.y != 0u;
          } else if (!hasDynRootBox && explodeOn) {
            let hzbShift = translateHighLowRelativeToEye(
              cf.baseCamHighNear.xyz,
              cf.baseCamLowScale.xyz,
              cf.hzbCamHigh.xyz,
              cf.hzbCamLow.xyz
            );
            let hzbRes = testExplodedBoxClipAndHzb(
              bMin,
              bMax,
              bMin,
              bMax,
              relAnchorInst,
              rotCol0Inst,
              rotCol1Inst,
              rotCol2Inst,
              hzbShift,
              cf.hzbRelativeVP,
              cf.explodeOrigin,
              cf.explodeUp,
              cf.explodeSpec,
              cf.explodeFlags,
              true,
              true
            );
            occluded = hzbRes.x != 0u || hzbRes.y != 0u;
          }
        }
        if (occluded) {
          emitOcc = true;
          atomicOr(&wgOccMask[lane >> 5u], 1u << (lane & 31u));
        } else {
          emitVis = true;
          atomicOr(&wgVisMask[lane >> 5u], 1u << (lane & 31u));
          rootCount = staticScene[rBase + 4u];
          if (rootCount > 0u) {
            wgRootCount[lane] = rootCount;
            atomicOr(&wgRootMask[lane >> 5u], 1u << (lane & 31u));
          }
        }
      }
    }
  }

  workgroupBarrier();

  let vMask0 = atomicLoad(&wgVisMask[0u]);
  let vMask1 = atomicLoad(&wgVisMask[1u]);
  let oMask0 = atomicLoad(&wgOccMask[0u]);
  let oMask1 = atomicLoad(&wgOccMask[1u]);
  let rMask0 = atomicLoad(&wgRootMask[0u]);
  let rMask1 = atomicLoad(&wgRootMask[1u]);

  if (lane == 0u) {
    let vTotal = countOneBits(vMask0) + countOneBits(vMask1);
    if (vTotal > 0u) {
      let maxVisInst = cf.arenaOffsets2.z;
      let vBase = atomicAdd(&visibleInstances.header[0u], vTotal);
      wgVisBase = vBase;
      if (vBase + vTotal > maxVisInst) {
        let overflow = min(vTotal, vBase + vTotal - maxVisInst);
        atomicAdd(&workArena.header[18u], overflow);
      }
    }
    let oTotal = countOneBits(oMask0) + countOneBits(oMask1);
    if (oTotal > 0u) {
      let maxOccInst = cf.counts1.z;
      let oBase = atomicAdd(&workArena.header[11u], oTotal);
      wgOccBase = oBase;
      if (oBase + oTotal > maxOccInst) {
        let overflow = min(oTotal, oBase + oTotal - maxOccInst);
        atomicAdd(&workArena.header[16u], overflow);
      }
    }
    commitRoots(vMask0, vMask1, wgVisBase, cf.arenaOffsets2.z, rMask0, rMask1);
  }

  workgroupBarrier();

  if (emitVis) {
    let visIdx = wgVisBase + ballotPrefix64(vMask0, vMask1, lane);
    if (visIdx < cf.arenaOffsets2.z) {
      if (!hzbComputed) {
        hzbOrigin = cf.hzbRelativeVP * vec4f(
          translateHighLowRelativeToEye(anchorHigh, anchorLow, cf.hzbCamHigh.xyz, cf.hzbCamLow.xyz),
          1.0
        );
        hzbMat = transforms[cf.sceneBases.z + tSlot];
      }
      writeVisibleInstance(visIdx, iBase, anchorHigh, anchorLow, currOrigin, currMat, hzbOrigin, hzbMat);
      if (rootCount > 0u) {
        let rootsBase = cf.sceneBases.x + staticScene[rBase + 7u];
        let maxNodes = cf.counts1.x;
        let rootBase = wgRootBase + wgRootCount[lane];
        for (var r = 0u; r < rootCount; r++) {
          let slot = rootBase + r;
          if (slot < maxNodes) {
            let qWord = slot * 2u;
            let rootNode = staticScene[rootsBase + r] & 0x0fffffffu;
            outNodeQueue.data[qWord] = visIdx;
            outNodeQueue.data[qWord + 1u] = rootNode | (0xfu << 28u);
          }
        }
      }
    }
  } else if (emitOcc) {
    let oSlot = wgOccBase + ballotPrefix64(oMask0, oMask1, lane);
    if (oSlot < cf.counts1.z) {
      workArena.data[cf.arenaOffsets.w + oSlot] = activeIdx;
    }
  }
}

@compute @workgroup_size(64)
fn seedPostTraversal(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane < 2u) {
    atomicStore(&wgVisMask[lane], 0u);
    atomicStore(&wgRootMask[lane], 0u);
  }
  wgRootCount[lane] = 0u;
  workgroupBarrier();

  let idx = (wid.y * numGroups.x + wid.x) * 64u + lane;
  let occInstCount = min(atomicLoad(&workArena.header[11u]), cf.counts1.z);
  let occNodeCount = min(atomicLoad(&workArena.header[15u]), cf.counts1.x);

  var emitVis = false;
  var emitOccNode = false;
  var iBase = 0u;
  var rBase = 0u;
  var tSlot = 0u;
  var anchorHigh = vec3f(0.0);
  var anchorLow = vec3f(0.0);
  var currOrigin = vec4f(0.0);
  var currMat = mat4x4f();
  var rootCount = 0u;
  var occVisIdx = 0u;
  var occNodeAndMask = 0u;

  if (idx < occInstCount) {
    let activeIdx = workArena.data[cf.arenaOffsets.w + idx];
    iBase = activeIdx * 24u;
    let resSlot = instanceCulls[iBase + 11u];
    rBase = resSlot * 24u;
    var bMin = vec3f(sFloat(rBase + 16u), sFloat(rBase + 17u), sFloat(rBase + 18u));
    var bMax = vec3f(sFloat(rBase + 19u), sFloat(rBase + 20u), sFloat(rBase + 21u));
    anchorHigh = vec3f(cFloat(iBase), cFloat(iBase + 1u), cFloat(iBase + 2u));
    anchorLow = vec3f(cFloat(iBase + 4u), cFloat(iBase + 5u), cFloat(iBase + 6u));
    tSlot = instanceCulls[iBase + 21u];
    currOrigin = cf.currRelativeVP * vec4f(
      translateHighLowRelativeToEye(anchorHigh, anchorLow, cf.currCamHigh.xyz, cf.currCamLow.xyz),
      1.0
    );
    currMat = transforms[tSlot];
    let pFlags = instanceCulls[iBase + 22u];
    let pHasTransform = (pFlags & 128u) != 0u;
    let pExplode = pHasTransform && (pFlags & 256u) != 0u && (cf.explodeFlags.x & 1u) != 0u && cf.explodeUp.w > 1e-5;
    let pAllowDynRoot = pHasTransform && (pFlags & 512u) != 0u;
    let pR15Tag = staticScene[rBase + 15u];
    var pHasDynRootBox = false;
    if (pAllowDynRoot && (pR15Tag & 0x80000000u) != 0u) {
      let rootDynSlotP = (pR15Tag & 0x7fffffffu) + staticScene[rBase] * 4u;
      let dBaseP = rootDynSlotP * 6u;
      let dlP = vec3f(dynNodeBounds[dBaseP], dynNodeBounds[dBaseP + 1u], dynNodeBounds[dBaseP + 2u]);
      let dhP = vec3f(dynNodeBounds[dBaseP + 3u], dynNodeBounds[dBaseP + 4u], dynNodeBounds[dBaseP + 5u]);
      if (dlP.x <= dhP.x && dlP.y <= dhP.y && dlP.z <= dhP.z) {
        bMin = dlP;
        bMax = dhP;
        pHasDynRootBox = true;
      }
    }
    let pCustomUnbounded = pHasTransform && !pExplode && (cf.explodeFlags.x & 4u) != 0u;
    var hzbRes = vec2u(0u, 0u);
    if (pHasDynRootBox) {
      hzbRes = testBoxClipAndHzb(bMin, bMax, currOrigin, currMat[0], currMat[1], currMat[2], true, false);
    } else if (pExplode) {
      let relAnchorP = (anchorHigh - cf.baseCamHighNear.xyz) + (anchorLow - cf.baseCamLowScale.xyz);
      let rotCol0P = vec3f(cFloat(iBase + 8u), cFloat(iBase + 9u), cFloat(iBase + 10u));
      let rotCol1P = vec3f(cFloat(iBase + 12u), cFloat(iBase + 13u), cFloat(iBase + 14u));
      let rotCol2P = vec3f(cFloat(iBase + 16u), cFloat(iBase + 17u), cFloat(iBase + 18u));
      let currShiftP = translateHighLowRelativeToEye(
        cf.baseCamHighNear.xyz,
        cf.baseCamLowScale.xyz,
        cf.currCamHigh.xyz,
        cf.currCamLow.xyz
      );
      hzbRes = testExplodedBoxClipAndHzb(
        bMin,
        bMax,
        bMin,
        bMax,
        relAnchorP,
        rotCol0P,
        rotCol1P,
        rotCol2P,
        currShiftP,
        cf.currRelativeVP,
        cf.explodeOrigin,
        cf.explodeUp,
        cf.explodeSpec,
        cf.explodeFlags,
        true,
        false
      );
    } else if (!pCustomUnbounded) {
      if (pHasTransform && all(bMin <= bMax)) {
        let minScaleP = max(cFloat(iBase + 7u), 1e-6);
        let manualExpandP = max(cf.explodeSpec.w, bitcast<f32>(cf.outlineInfo.z)) / minScaleP;
        bMin -= vec3f(manualExpandP);
        bMax += vec3f(manualExpandP);
      }
      hzbRes = testBoxClipAndHzb(bMin, bMax, currOrigin, currMat[0], currMat[1], currMat[2], true, false);
    }
    if (hzbRes.y == 0u) {
      emitVis = true;
      atomicOr(&wgVisMask[lane >> 5u], 1u << (lane & 31u));
      rootCount = staticScene[rBase + 4u];
      if (rootCount > 0u) {
        wgRootCount[lane] = rootCount;
        atomicOr(&wgRootMask[lane >> 5u], 1u << (lane & 31u));
      }
    }
  } else {
    let occIdx = idx - occInstCount;
    if (occIdx < occNodeCount) {
      let srcWord = cf.arenaOffsets.z + occIdx * 2u;
      occVisIdx = workArena.data[srcWord];
      occNodeAndMask = workArena.data[srcWord + 1u];
      emitOccNode = true;
      wgRootCount[lane] = 1u;
      atomicOr(&wgRootMask[lane >> 5u], 1u << (lane & 31u));
    }
  }

  workgroupBarrier();

  let vMask0 = atomicLoad(&wgVisMask[0u]);
  let vMask1 = atomicLoad(&wgVisMask[1u]);
  let rMask0 = atomicLoad(&wgRootMask[0u]);
  let rMask1 = atomicLoad(&wgRootMask[1u]);

  if (lane == 0u) {
    let vTotal = countOneBits(vMask0) + countOneBits(vMask1);
    if (vTotal > 0u) {
      let maxVisInst = cf.arenaOffsets2.z;
      let vBase = atomicAdd(&visibleInstances.header[0u], vTotal);
      wgVisBase = vBase;
      if (vBase + vTotal > maxVisInst) {
        let overflow = min(vTotal, vBase + vTotal - maxVisInst);
        atomicAdd(&workArena.header[18u], overflow);
      }
    }
    commitRoots(vMask0, vMask1, wgVisBase, cf.arenaOffsets2.z, rMask0, rMask1);
  }

  workgroupBarrier();

  if (emitVis) {
    let visIdx = wgVisBase + ballotPrefix64(vMask0, vMask1, lane);
    if (visIdx < cf.arenaOffsets2.z) {
      let hzbOrigin = cf.hzbRelativeVP * vec4f(
        translateHighLowRelativeToEye(anchorHigh, anchorLow, cf.hzbCamHigh.xyz, cf.hzbCamLow.xyz),
        1.0
      );
      let hzbMat = transforms[cf.sceneBases.z + tSlot];
      writeVisibleInstance(visIdx, iBase, anchorHigh, anchorLow, currOrigin, currMat, hzbOrigin, hzbMat);
      if (rootCount > 0u) {
        let rootsBase = cf.sceneBases.x + staticScene[rBase + 7u];
        let maxNodes = cf.counts1.x;
        let rootBase = wgRootBase + wgRootCount[lane];
        for (var r = 0u; r < rootCount; r++) {
          let slot = rootBase + r;
          if (slot < maxNodes) {
            let qWord = slot * 2u;
            let rootNode = staticScene[rootsBase + r] & 0x0fffffffu;
            outNodeQueue.data[qWord] = visIdx;
            outNodeQueue.data[qWord + 1u] = rootNode | (0xfu << 28u);
          }
        }
      }
    }
  } else if (emitOccNode) {
    let slot = wgRootBase + wgRootCount[lane];
    if (slot < cf.counts1.x) {
      let qWord = slot * 2u;
      outNodeQueue.data[qWord] = occVisIdx;
      outNodeQueue.data[qWord + 1u] = occNodeAndMask;
    }
  }
}
