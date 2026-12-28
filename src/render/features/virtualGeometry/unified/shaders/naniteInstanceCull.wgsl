// Instance-level frustum + Two-Pass Reverse-Z HZB culling & root node seeding (WebGPU 1.0 Core).
// Prepended with translateHighLowRelativeToEye.wgsl, common/naniteCullAbi.wgsl, and naniteHzbSample.wgsl.
struct VisibleInstances {
  header: array<atomic<u32>, 16>,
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

// @DYN_START
// Load double-buffered resource root AABB (bank 0 or 1 via per-resource header at dynBaseSlot * 12).
fn loadDynRootBox(
  rBase: u32,
  usePrev: bool,
  outLo: ptr<function, vec3f>,
  outHi: ptr<function, vec3f>
) -> bool {
  let r15Tag = staticScene[rBase + 15u];
  if ((r15Tag & 0x80000000u) == 0u) {
    return false;
  }
  let dynBaseSlot = r15Tag & 0x7fffffffu;
  let parity = bitcast<u32>(dynNodeBounds[dynBaseSlot * 12u + select(0u, 1u, usePrev)]);
  if (parity > 1u) {
    return false;
  }
  let rootDynSlot = dynBaseSlot + 1u + staticScene[rBase] * 4u;
  let dBase = rootDynSlot * 12u + parity * 6u;
  let dl = vec3f(dynNodeBounds[dBase], dynNodeBounds[dBase + 1u], dynNodeBounds[dBase + 2u]);
  let dh = vec3f(dynNodeBounds[dBase + 3u], dynNodeBounds[dBase + 4u], dynNodeBounds[dBase + 5u]);
  if (dl.x <= dh.x && dl.y <= dh.y && dl.z <= dh.z) {
    *outLo = dl;
    *outHi = dh;
    return true;
  }
  return false;
}
// @DYN_END

// ballotPrefix64 is prepended from common/naniteCullAbi.wgsl.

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
      let rootOverflow = min(rootTotal, dstBase + rootTotal - maxNodes);
      atomicAdd(&outNodeQueue.header[4u], dstBase + rootTotal - maxNodes);
      atomicAdd(&workArena.header[18u], rootOverflow);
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
    let hasFeatureTransform = NANITE_CULL_DYNAMIC && ((flags & 128u) != 0u);
    let hasExplodeTransform = NANITE_CULL_DYNAMIC && ((flags & 256u) != 0u);
    let skipInst = (!isMixed && !hasOutline) && (isAlphaZero || (isBlend && (cf.sceneBases.w & 4u) == 0u));
    if (!skipInst) {
      let resSlot = instanceCulls[iBase + 11u];
      rBase = resSlot * 24u;
      var bMin = vec3f(sFloat(rBase + 16u), sFloat(rBase + 17u), sFloat(rBase + 18u));
      var bMax = vec3f(sFloat(rBase + 19u), sFloat(rBase + 20u), sFloat(rBase + 21u));
      var hasDynRootBox = false;
      var hasPrevDynRootBox = false;
      var prevDynLo = bMin;
      var prevDynHi = bMax;
      // @DYN_START
      let allowDynRoot = hasFeatureTransform && (flags & 512u) != 0u;
      if (allowDynRoot) {
        var dl = vec3f(0.0);
        var dh = vec3f(0.0);
        if (loadDynRootBox(rBase, false, &dl, &dh)) {
          bMin = dl;
          bMax = dh;
          hasDynRootBox = true;
        }
        var pl = vec3f(0.0);
        var ph = vec3f(0.0);
        if (loadDynRootBox(rBase, true, &pl, &ph)) {
          prevDynLo = pl;
          prevDynHi = ph;
          hasPrevDynRootBox = true;
        }
      }
      // @DYN_END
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
      var runFrustum = false;
      var fLo = bMin;
      var fHi = bMax;
      var fOrigin = currOrigin;
      var fCol0 = currMat[0];
      var fCol1 = currMat[1];
      var fCol2 = currMat[2];
      // @DYN_START
      var explodedWb = ExplodedWorldBox(vec3f(0.0), vec3f(0.0), false);
      if (hasDynRootBox) {
        runFrustum = true;
      } else if (explodeOn) {
        let relAnchorInst = (anchorHigh - cf.baseCamHighNear.xyz) + (anchorLow - cf.baseCamLowScale.xyz);
        let rotCol0Inst = vec3f(cFloat(iBase + 8u), cFloat(iBase + 9u), cFloat(iBase + 10u));
        let rotCol1Inst = vec3f(cFloat(iBase + 12u), cFloat(iBase + 13u), cFloat(iBase + 14u));
        let rotCol2Inst = vec3f(cFloat(iBase + 16u), cFloat(iBase + 17u), cFloat(iBase + 18u));
        explodedWb = computeExplodedWorldBoxTight(
          bMin,
          bMax,
          bMin,
          bMax,
          vec3f(1.0),
          vec3f(-1.0),
          relAnchorInst,
          rotCol0Inst,
          rotCol1Inst,
          rotCol2Inst,
          cf.explodeOrigin,
          cf.explodeUp,
          cf.explodeSpec,
          cf.explodeFlags
        );
        if (explodedWb.valid) {
          runFrustum = true;
          let currShift = translateHighLowRelativeToEye(
            cf.baseCamHighNear.xyz,
            cf.baseCamLowScale.xyz,
            cf.currCamHigh.xyz,
            cf.currCamLow.xyz
          );
          fLo = explodedWb.lo + currShift;
          fHi = explodedWb.hi + currShift;
          fOrigin = cf.currRelativeVP[3];
          fCol0 = cf.currRelativeVP[0];
          fCol1 = cf.currRelativeVP[1];
          fCol2 = cf.currRelativeVP[2];
        }
      } else
      // @DYN_END
      if (!customUnboundedFallback) {
        runFrustum = true;
        if (hasFeatureTransform && all(bMin <= bMax)) {
          let minScale = max(cFloat(iBase + 7u), 1e-6);
          let manualExpand = max(cf.explodeSpec.w, bitcast<f32>(cf.outlineInfo.z)) / minScale;
          bMin -= vec3f(manualExpand);
          bMax += vec3f(manualExpand);
          fLo = bMin;
          fHi = bMax;
        }
      }
      let isOrtho = (cf.sceneBases.w & 1u) != 0u;
      let minInstPx = bitcast<f32>(cf.outlineInfo.w);
      let vpDim = vec2f(f32(cf.hzbDims[0].x), f32(cf.hzbDims[0].y));
      let useSmallCull =
        minInstPx > 0.0 && !hasOutline && !hasFeatureTransform && !isOrtho && vpDim.x > 16.0 && vpDim.y > 16.0;
      let frustumVisible =
        !runFrustum ||
        select(
          testBoxFrustumOnly(fLo, fHi, fOrigin, fCol0, fCol1, fCol2),
          testBoxFrustumAndMinPixels(fLo, fHi, fOrigin, fCol0, fCol1, fCol2, minInstPx, vpDim),
          useSmallCull
        );
      if (frustumVisible) {
        let historyValid = (cf.sceneBases.w & 2u) != 0u;
        var occluded = false;
        if (historyValid && !isBlend && !isMixed && !hasOutline) {
          var runHzb = false;
          var hLo = bMin;
          var hHi = bMax;
          var hOrigin = vec4f(0.0);
          var hCol0 = vec4f(0.0);
          var hCol1 = vec4f(0.0);
          var hCol2 = vec4f(0.0);
          if (!hasFeatureTransform || hasPrevDynRootBox) {
            hzbOrigin = cf.hzbRelativeVP * vec4f(
              translateHighLowRelativeToEye(anchorHigh, anchorLow, cf.hzbCamHigh.xyz, cf.hzbCamLow.xyz),
              1.0
            );
            hzbMat = transforms[cf.sceneBases.z + tSlot];
            hzbComputed = true;
            runHzb = true;
            hLo = select(bMin, prevDynLo, hasPrevDynRootBox);
            hHi = select(bMax, prevDynHi, hasPrevDynRootBox);
            hOrigin = hzbOrigin;
            hCol0 = hzbMat[0];
            hCol1 = hzbMat[1];
            hCol2 = hzbMat[2];
          // @DYN_START
          } else if (!hasDynRootBox && explodeOn && explodedWb.valid && dynBoundsPrevSame) {
            let hzbShift = translateHighLowRelativeToEye(
              cf.baseCamHighNear.xyz,
              cf.baseCamLowScale.xyz,
              cf.hzbCamHigh.xyz,
              cf.hzbCamLow.xyz
            );
            runHzb = true;
            hLo = explodedWb.lo + hzbShift;
            hHi = explodedWb.hi + hzbShift;
            hOrigin = cf.hzbRelativeVP[3];
            hCol0 = cf.hzbRelativeVP[0];
            hCol1 = cf.hzbRelativeVP[1];
            hCol2 = cf.hzbRelativeVP[2];
          // @DYN_END
          }
          if (runHzb) {
            let hzbRes = testBoxClipAndHzb(hLo, hHi, hOrigin, hCol0, hCol1, hCol2, true, true);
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
        atomicAdd(&workArena.header[22u], overflow);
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
    let pHasTransform = NANITE_CULL_DYNAMIC && ((pFlags & 128u) != 0u);
    let pExplode = NANITE_CULL_DYNAMIC && pHasTransform && (pFlags & 256u) != 0u && (cf.explodeFlags.x & 1u) != 0u && cf.explodeUp.w > 1e-5;
    let pAllowDynRoot = NANITE_CULL_DYNAMIC && pHasTransform && (pFlags & 512u) != 0u;
    var pHasDynRootBox = false;
    // @DYN_START
    if (pAllowDynRoot) {
      var dlP = vec3f(0.0);
      var dhP = vec3f(0.0);
      if (loadDynRootBox(rBase, false, &dlP, &dhP)) {
        bMin = dlP;
        bMax = dhP;
        pHasDynRootBox = true;
      }
    }
    // @DYN_END
    let pCustomUnbounded = pHasTransform && !pExplode && (cf.explodeFlags.x & 4u) != 0u;
    var pRunHzb = false;
    var pLo = bMin;
    var pHi = bMax;
    var pOrigin = currOrigin;
    var pCol0 = currMat[0];
    var pCol1 = currMat[1];
    var pCol2 = currMat[2];
    // @DYN_START
    if (pHasDynRootBox) {
      pRunHzb = true;
    } else if (pExplode) {
      let relAnchorP = (anchorHigh - cf.baseCamHighNear.xyz) + (anchorLow - cf.baseCamLowScale.xyz);
      let rotCol0P = vec3f(cFloat(iBase + 8u), cFloat(iBase + 9u), cFloat(iBase + 10u));
      let rotCol1P = vec3f(cFloat(iBase + 12u), cFloat(iBase + 13u), cFloat(iBase + 14u));
      let rotCol2P = vec3f(cFloat(iBase + 16u), cFloat(iBase + 17u), cFloat(iBase + 18u));
      let wbP = computeExplodedWorldBoxTight(
        bMin,
        bMax,
        bMin,
        bMax,
        vec3f(1.0),
        vec3f(-1.0),
        relAnchorP,
        rotCol0P,
        rotCol1P,
        rotCol2P,
        cf.explodeOrigin,
        cf.explodeUp,
        cf.explodeSpec,
        cf.explodeFlags
      );
      if (wbP.valid) {
        let currShiftP = translateHighLowRelativeToEye(
          cf.baseCamHighNear.xyz,
          cf.baseCamLowScale.xyz,
          cf.currCamHigh.xyz,
          cf.currCamLow.xyz
        );
        pRunHzb = true;
        pLo = wbP.lo + currShiftP;
        pHi = wbP.hi + currShiftP;
        pOrigin = cf.currRelativeVP[3];
        pCol0 = cf.currRelativeVP[0];
        pCol1 = cf.currRelativeVP[1];
        pCol2 = cf.currRelativeVP[2];
      }
    } else
    // @DYN_END
    if (!pCustomUnbounded) {
      pRunHzb = true;
      if (pHasTransform && all(bMin <= bMax)) {
        let minScaleP = max(cFloat(iBase + 7u), 1e-6);
        let manualExpandP = max(cf.explodeSpec.w, bitcast<f32>(cf.outlineInfo.z)) / minScaleP;
        pLo = bMin - vec3f(manualExpandP);
        pHi = bMax + vec3f(manualExpandP);
      }
    }
    var hzbRes = vec2u(0u, 0u);
    if (pRunHzb) {
      hzbRes = testBoxClipAndHzb(pLo, pHi, pOrigin, pCol0, pCol1, pCol2, true, false);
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
        atomicAdd(&workArena.header[22u], overflow);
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
