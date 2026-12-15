// Adaptive 1..3-level BVH node traversal with Two-Pass Reverse-Z HZB culling & streaming demand emission (WebGPU 1.0 Core).
// Prepended with naniteHzbSample.wgsl (which uses binding 8 pyramid).
// Adaptive multi-level node split logic ported from UE5.9.0 NaniteHierarchyTraversal.ush / NaniteHierarchyTraversalCommon.ush
// (commit 3eff67728f3af055923319b71972e86b39cc77bd). Copyright Epic Games, Inc. All Rights Reserved.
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
  counts0: vec4u,
  counts1: vec4u,
  sceneBases: vec4u,
  stateBases: vec4u,
  arenaOffsets: vec4u,
  arenaOffsets2: vec4u,
  hzbDims: array<vec4u, 4>,
  outlineInfo: vec4u,
  explodeOrigin: vec4f,
  explodeUp: vec4f,
  explodeSpec: vec4f,
  explodeFlags: vec4u,
}

struct NodeQueueIn {
  header: array<u32, 400>,
  data: array<u32>,
}

struct NodeQueueOut {
  header: array<atomic<u32>, 400>,
  data: array<u32>,
}

struct VisibleInstancesRead {
  header: array<u32, 16>,
  data: array<u32>,
}

struct WorkArena {
  header: array<atomic<u32>, 32>,
  data: array<u32>,
}

@group(0) @binding(0) var<uniform> cf: CullFrame;
@group(0) @binding(1) var<storage, read> inNodeQueue: NodeQueueIn;
@group(0) @binding(2) var<storage, read_write> outNodeQueue: NodeQueueOut;
@group(0) @binding(3) var<storage, read> visibleInstances: VisibleInstancesRead;
@group(0) @binding(4) var<storage, read> staticScene: array<u32>;
@group(0) @binding(5) var<storage, read> residencyData: array<u32>;
@group(0) @binding(6) var<storage, read_write> workArena: WorkArena;
@group(0) @binding(7) var<storage, read_write> selectionState: array<atomic<u32>>;
@group(0) @binding(8) var pyramid: texture_2d<f32>;
@group(0) @binding(9) var<storage, read> dynNodeBounds: array<f32>;
@group(1) @binding(0) var<uniform> stepInfo: vec4u;

var<workgroup> wgNodeMask: array<atomic<u32>, 2>;
var<workgroup> wgNodeBase: u32;
var<workgroup> wgCandMask: array<atomic<u32>, 2>;
var<workgroup> wgCandCount: array<u32, 64>;
var<workgroup> wgCandBase: u32;
var<workgroup> wgOccSiblings: array<atomic<u32>, 64>;
var<workgroup> wgOccMask: array<atomic<u32>, 2>;
var<workgroup> wgOccBase: u32;

fn sFloat(wordIdx: u32) -> f32 {
  return bitcast<f32>(staticScene[wordIdx]);
}

fn vVec4(base: u32) -> vec4f {
  return vec4f(
    bitcast<f32>(visibleInstances.data[base]),
    bitcast<f32>(visibleInstances.data[base + 1u]),
    bitcast<f32>(visibleInstances.data[base + 2u]),
    bitcast<f32>(visibleInstances.data[base + 3u])
  );
}

fn updateOutQueueDispatch(outHeader: u32, newEnd: u32) {
  if (newEnd == 0u) {
    return;
  }
  let budget = bitcast<u32>(cf.forwardBudget.w);
  let groups = min(newEnd, max(budget, (newEnd + 15u) >> 4u));
  let maxWg = cf.counts1.w;
  let wx = min(groups, maxWg);
  let wy = (groups + wx - 1u) / wx;
  atomicMax(&outNodeQueue.header[outHeader], wx);
  atomicMax(&outNodeQueue.header[outHeader + 1u], wy);
}

fn recordPriorityDemand(instanceId: u32, pg: u32, prio: u32) {
  if (instanceId > 0x1ffffu || pg > 0x3fffu) {
    return;
  }
  let key = 0x80000000u | ((instanceId & 0x1ffffu) << 14u) | (pg & 0x3fffu);
  var slot = ((key * 2654435761u) >> 20u) & 4095u;
  for (var probe = 0u; probe < 16u; probe++) {
    let base = 4u + slot * 2u;
    let existing = atomicLoad(&selectionState[base]);
    if (existing == key) {
      atomicMax(&selectionState[base + 1u], prio);
      return;
    }
    if (existing == 0u) {
      let cas = atomicCompareExchangeWeak(&selectionState[base], 0u, key);
      if (cas.exchanged || cas.old_value == key) {
        atomicMax(&selectionState[base + 1u], prio);
        return;
      }
    }
    slot = (slot + 1u) & 4095u;
  }
  atomicAdd(&selectionState[2u], 1u);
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

fn runNodeCull(isPostPass: bool, wid: vec3u, numGroups: vec3u, lane: u32) {
  let inHeader = stepInfo.x;
  let outHeader = stepInfo.y;
  let nodeCount = min(inNodeQueue.header[inHeader + 3u], cf.counts1.x);
  let hasNodes = nodeCount > 0u;

  if (lane < 2u) {
    atomicStore(&wgNodeMask[lane], 0u);
    atomicStore(&wgCandMask[lane], 0u);
    atomicStore(&wgOccMask[lane], 0u);
  }
  atomicStore(&wgOccSiblings[lane], 0u);
  wgCandCount[lane] = 0u;
  workgroupBarrier();

  let safeCount = max(nodeCount, 1u);
  let budget = min(bitcast<u32>(cf.forwardBudget.w), safeCount);
  let depth2Cap = budget * 4u;
  var baseDepth = 1u;
  var upgradedGroups = 0u;
  if (safeCount <= depth2Cap) {
    baseDepth = 2u;
    upgradedGroups = (depth2Cap - safeCount) / 3u;
  } else {
    let cap = budget * 16u;
    upgradedGroups = (cap - min(safeCount, cap)) / 12u;
  }

  let groupId = wid.y * numGroups.x + wid.x;
  let depth = select(baseDepth, baseDepth + 1u, groupId < upgradedGroups);
  let laneBits = 2u * depth;
  let localNode = lane >> laneBits;
  let baseNodesPerGroup = 64u >> (2u * baseDepth);
  let upgradedNodesPerGroup = baseNodesPerGroup >> 2u;
  let groupNodeOffset =
    groupId * baseNodesPerGroup - min(groupId, upgradedGroups) * (baseNodesPerGroup - upgradedNodesPerGroup);
  let rootIndex = groupNodeOffset + localNode;
  let nodeValid = hasNodes && (rootIndex < nodeCount);
  let clampedIdx = select(0u, min(rootIndex, safeCount - 1u), hasNodes);

  var visInstIdx = 0u;
  var parentRef = 0u;
  var enabledMask = 0u;
  var instBase = 0u;
  var resSlot = 0u;
  var rBase = 0u;
  var nodeBase = 0u;
  if (hasNodes) {
    let qWord = clampedIdx * 2u;
    visInstIdx = inNodeQueue.data[qWord];
    let nodePacked = inNodeQueue.data[qWord + 1u];
    parentRef = nodePacked & 0x0fffffffu;
    enabledMask = nodePacked >> 28u;
    instBase = visInstIdx * 52u;
    resSlot = visibleInstances.data[instBase + 47u];
    rBase = resSlot * 24u;
    nodeBase = cf.sceneBases.x + staticScene[rBase + 5u];
  }
  let initialBelowBits = 2u * (depth - 1u);
  var childIndex = (lane >> initialBelowBits) & 3u;
  var frontierValid = nodeValid;
  if (isPostPass) {
    frontierValid = frontierValid && ((enabledMask & (1u << childIndex)) != 0u);
  }
  var walking = frontierValid;

  if (depth > 1u) {
    for (var ancestorLevel = 0u; ancestorLevel < 2u; ancestorLevel++) {
      if (walking && ancestorLevel + 1u < depth) {
        let belowBits = 2u * (depth - 1u - ancestorLevel);
        let childOff = nodeBase + (parentRef * 4u + childIndex) * 16u;
        let kindAndCount = staticScene[childOff + 12u];
        let kind = kindAndCount & 3u;
        let stopDescent = (kindAndCount & 0x10000u) != 0u;
        if (kind != 1u || stopDescent) {
          walking = false;
          frontierValid = (lane & ((1u << belowBits) - 1u)) == 0u;
        } else {
          parentRef = staticScene[childOff + 13u];
          childIndex = (lane >> (belowBits - 2u)) & 3u;
        }
      }
    }
  }

  var emitNode = false;
  var emitChildNode = 0u;
  var emitCandLen = 0u;
  var emitFirstCluster = 0u;
  var laneOccluded = false;
  var leafPrio = 1u;
  var instId = 0u;

  if (frontierValid) {
    let cOff = nodeBase + (parentRef * 4u + childIndex) * 16u;
    let kindAndCount = staticScene[cOff + 12u];
    let kind = kindAndCount & 3u;
    if (kind != 0u) {
      let relAnchor = vVec4(instBase + 32u);
      let rotCol0 = vVec4(instBase + 36u);
      let rotCol1 = vVec4(instBase + 40u);
      let rotCol2 = vVec4(instBase + 44u);
      instId = bitcast<u32>(rotCol1.w);
      let maxScale = relAnchor.w;
      let minScale = rotCol0.w;
      let ortho = (cf.sceneBases.w & 1u) != 0u;
      let effectiveScale = max(cf.baseCamLowScale.w * minScale, 1e-12);

      let lx = sFloat(cOff);
      let ly = sFloat(cOff + 1u);
      let lz = sFloat(cOff + 2u);
      let lr = sFloat(cOff + 3u);
      let instFlagsNode = visibleInstances.data[instBase + 50u];
      let hasNodeTransform = (instFlagsNode & 128u) != 0u;
      let hasNodeExplode = (instFlagsNode & 256u) != 0u;
      let allowDynNodeBox = hasNodeTransform && (instFlagsNode & 512u) != 0u;
      let explodeOn = hasNodeExplode && (cf.explodeFlags.x & 1u) != 0u && cf.explodeUp.w > 1e-5;
      let dynBoundsPrevSame = (cf.explodeFlags.x & 2u) != 0u;
      let instLo = vec3f(sFloat(rBase + 16u), sFloat(rBase + 17u), sFloat(rBase + 18u));
      let instHi = vec3f(sFloat(rBase + 19u), sFloat(rBase + 20u), sFloat(rBase + 21u));
      let instBoundsValid = all(instLo <= instHi);
      let r15Tag = staticScene[rBase + 15u];
      var hasDynNodeBox = false;
      var dynLo = vec3f(1.0);
      var dynHi = vec3f(-1.0);
      if (allowDynNodeBox && (r15Tag & 0x80000000u) != 0u) {
        let dynSlot = (r15Tag & 0x7fffffffu) + parentRef * 4u + childIndex;
        let dBase = dynSlot * 6u;
        let dl = vec3f(dynNodeBounds[dBase], dynNodeBounds[dBase + 1u], dynNodeBounds[dBase + 2u]);
        let dh = vec3f(dynNodeBounds[dBase + 3u], dynNodeBounds[dBase + 4u], dynNodeBounds[dBase + 5u]);
        if (dl.x <= dh.x && dl.y <= dh.y && dl.z <= dh.z) {
          dynLo = dl;
          dynHi = dh;
          hasDynNodeBox = true;
        }
      }
      let geomHalfInfo = select(
        vec4f(0.0),
        unpackGeomMaxHalf(staticScene[rBase + 22u], staticScene[rBase + 23u]),
        explodeOn && !hasDynNodeBox
      );
      let hasGeomHalf = geomHalfInfo.w > 0.5;
      var hasNodeCentroid = false;
      var nodeCLo = vec3f(1.0);
      var nodeCHi = vec3f(-1.0);
      if (explodeOn && !hasDynNodeBox && r15Tag != 0u && (r15Tag & 0x80000000u) == 0u) {
        let ncBase = cf.sceneBases.x + (r15Tag - 1u);
        let recWord = ncBase + 6u + (parentRef * 4u + childIndex) * 3u;
        let w0 = staticScene[recWord];
        let w1 = staticScene[recWord + 1u];
        let w2 = staticScene[recWord + 2u];
        let qx0 = w0 & 0xffffu;
        let qy0 = w0 >> 16u;
        let qz0 = w1 & 0xffffu;
        let qx1 = w1 >> 16u;
        let qy1 = w2 & 0xffffu;
        let qz1 = w2 >> 16u;
        if (qx0 <= qx1 && qy0 <= qy1 && qz0 <= qz1) {
          let cOrig = vec3f(sFloat(ncBase), sFloat(ncBase + 1u), sFloat(ncBase + 2u));
          let cScale = vec3f(sFloat(ncBase + 3u), sFloat(ncBase + 4u), sFloat(ncBase + 5u));
          nodeCLo = cOrig + vec3f(f32(qx0), f32(qy0), f32(qz0)) * cScale;
          nodeCHi = cOrig + vec3f(f32(qx1), f32(qy1), f32(qz1)) * cScale;
          hasNodeCentroid = true;
        }
      }
      let rawSphere = vec4f(
        relAnchor.xyz + rotCol0.xyz * lx + rotCol1.xyz * ly + rotCol2.xyz * lz,
        lr * maxScale
      );
      var sphere = rawSphere;
      var lodSphere = rawSphere;
      var prioSphere = rawSphere;
      var skipSpherePlaneTest = false;
      if (hasNodeTransform) {
        if (hasDynNodeBox) {
          // Exact GPU-refitted dynamic local AABB (handles both explode AND arbitrary manual transforms).
          let dCenter = 0.5 * (dynLo + dynHi);
          let dHalf = max(0.5 * (dynHi - dynLo), vec3f(0.0));
          let dWorldC =
            relAnchor.xyz +
            rotCol0.xyz * dCenter.x +
            rotCol1.xyz * dCenter.y +
            rotCol2.xyz * dCenter.z;
          let dWorldR = length(dHalf) * maxScale;
          sphere = vec4f(dWorldC, dWorldR);
          prioSphere = vec4f(dWorldC, dWorldR);
        } else if (explodeOn) {
          if (hasNodeCentroid) {
            let cLocalCenter = 0.5 * (nodeCLo + nodeCHi);
            let cLocalHalf = max(0.5 * (nodeCHi - nodeCLo), vec3f(0.0));
            let cWorldCenter =
              relAnchor.xyz +
              rotCol0.xyz * cLocalCenter.x +
              rotCol1.xyz * cLocalCenter.y +
              rotCol2.xyz * cLocalCenter.z;
            let cHV = computeBoxHorizVertSpan(
              cLocalHalf,
              cf.explodeUp.xyz,
              rotCol0.xyz,
              rotCol1.xyz,
              rotCol2.xyz
            );
            let dispEnv = computeExplodeDispEnvelope(
              cWorldCenter,
              cHV.x,
              cHV.y,
              cf.explodeOrigin,
              cf.explodeUp,
              cf.explodeSpec,
              cf.explodeFlags
            );
            let progress = cf.explodeUp.w;
            let scaleVal = mix(1.0, cf.explodeSpec.z, progress);
            let ss = explodeScaleSpinFactor(scaleVal, cf.explodeSpec.y, progress, cf.explodeFlags.y);
            let maxVertToCentroid =
              length(rawSphere.xyz - cWorldCenter) + hypot2(cHV.x, cHV.y) + rawSphere.w;
            let localSlack = ss.x * maxVertToCentroid;
            let manualPad = max(cf.explodeSpec.w, 0.0);
            sphere = vec4f(
              rawSphere.xyz + dispEnv.disp,
              rawSphere.w + hypot2(dispEnv.hSpread, dispEnv.vSpread) + localSlack + manualPad
            );
            prioSphere = vec4f(cWorldCenter + dispEnv.disp, rawSphere.w);
          } else if (instBoundsValid) {
            let featHalfLocal = select(
              0.5 * (instHi - instLo),
              min(0.5 * (instHi - instLo), geomHalfInfo.xyz),
              hasGeomHalf
            );
            let instHV = computeBoxHorizVertSpan(
              featHalfLocal,
              cf.explodeUp.xyz,
              rotCol0.xyz,
              rotCol1.xyz,
              rotCol2.xyz
            );
            let envS = computeExplodeWorldEnvelope(
              rawSphere.xyz,
              rawSphere.w,
              instHV.x,
              instHV.y,
              cf.explodeOrigin,
              cf.explodeUp,
              cf.explodeSpec,
              cf.explodeFlags,
              bitcast<f32>(cf.outlineInfo.z)
            );
            sphere = vec4f(rawSphere.xyz + envS.xyz, rawSphere.w + envS.w);
            prioSphere = vec4f(rawSphere.xyz + envS.xyz, rawSphere.w);
          } else {
            skipSpherePlaneTest = true;
          }
        } else if ((cf.explodeFlags.x & 4u) != 0u) {
          skipSpherePlaneTest = true;
        } else {
          let manualExpand = max(cf.explodeSpec.w, bitcast<f32>(cf.outlineInfo.z));
          sphere = vec4f(rawSphere.xyz, rawSphere.w + manualExpand);
        }
        // Keep lodSphere strictly isometric per instance (matching clusterCull verbatim for crack-free LOD cuts).
        if (explodeOn) {
          let instLocalCenter = select(vec3f(0.0), 0.5 * (instLo + instHi), instBoundsValid);
          let instCenterWorld =
            relAnchor.xyz +
            rotCol0.xyz * instLocalCenter.x +
            rotCol1.xyz * instLocalCenter.y +
            rotCol2.xyz * instLocalCenter.z;
          lodSphere = computeExplodeLodSphere(
            rawSphere,
            instCenterWorld,
            cf.explodeOrigin,
            cf.explodeUp,
            cf.explodeSpec,
            cf.explodeFlags
          );
          if (!hasDynNodeBox && !hasNodeCentroid && !instBoundsValid) {
            prioSphere = lodSphere;
          }
        }
      }
      var visible = skipSpherePlaneTest || isSphereVisiblePlanes(cf.planes, sphere);
      if (visible) {
        let useIsotropicLod = hasNodeTransform && !explodeOn;
        let edge = select(
          projectedEdgeScales(lodSphere, cf.baseCamHighNear.w, cf.forwardBudget.xyz, ortho),
          projectedEdgeScalesIsotropic(lodSphere, cf.baseCamHighNear.w, ortho),
          useIsotropicLod
        );
        let maxParentErr = sFloat(cOff + 11u);
        if (edge.x > effectiveScale * maxParentErr) {
          visible = false;
        } else {
          let prioEdge = select(
            edge.x,
            select(
              projectedEdgeScales(prioSphere, cf.baseCamHighNear.w, cf.forwardBudget.xyz, ortho).x,
              projectedEdgeScalesIsotropic(prioSphere, cf.baseCamHighNear.w, ortho).x,
              useIsotropicLod
            ),
            hasNodeTransform && (hasDynNodeBox || explodeOn)
          );
          let projRatio = (effectiveScale * max(maxParentErr, 1e-4)) / max(prioEdge, 1e-6);
          leafPrio = clamp(u32(projRatio * 256.0), 1u, 0x00ffffffu);
          if (kind == 2u) {
            let partCounterBase = staticScene[rBase + 12u];
            let partIndex = staticScene[cOff + 15u];
            let partCounter = bitcast<i32>(residencyData[partCounterBase + partIndex]);
            let minimumErr = sFloat(cOff + 7u) * select(1.0, -1.0, partCounter > 0);
            if (edge.y < effectiveScale * minimumErr) {
              visible = false;
            }
          }
        }
      }

      if (visible) {
        let bx = sFloat(cOff + 4u);
        let by = sFloat(cOff + 5u);
        let bz = sFloat(cOff + 6u);
        let ex = sFloat(cOff + 8u);
        let ey = sFloat(cOff + 9u);
        let ez = sFloat(cOff + 10u);
        if (ex >= 0.0) {
          let instFlags = visibleInstances.data[instBase + 50u];
          let skipNodeHzb = (instFlags & (4u | 16u | 32u)) != 0u || (hasNodeTransform && !explodeOn && !hasDynNodeBox);
          let currOrigin = vVec4(instBase);
          let currCol0 = vVec4(instBase + 4u);
          let currCol1 = vVec4(instBase + 8u);
          let currCol2 = vVec4(instBase + 12u);
          var lo = vec3f(bx - ex, by - ey, bz - ez);
          var hi = vec3f(bx + ex, by + ey, bz + ez);
          if (hasDynNodeBox) {
            // Exact GPU-refitted transformed local AABB (already includes explode + manual overrides) -> zero-inflation frustum & Two-Pass Reverse-Z HZB!
            let frustumBox = testBoxClipAndHzb(dynLo, dynHi, currOrigin, currCol0, currCol1, currCol2, false, true);
            if (frustumBox.x != 0u) {
              visible = false;
            } else if (!skipNodeHzb) {
              if (!isPostPass) {
                let historyValid = (cf.sceneBases.w & 2u) != 0u && dynBoundsPrevSame;
                if (historyValid) {
                  let hzbOrigin = vVec4(instBase + 16u);
                  let hzbCol0 = vVec4(instBase + 20u);
                  let hzbCol1 = vVec4(instBase + 24u);
                  let hzbCol2 = vVec4(instBase + 28u);
                  let hzbRes = testBoxClipAndHzb(dynLo, dynHi, hzbOrigin, hzbCol0, hzbCol1, hzbCol2, true, true);
                  if (hzbRes.x != 0u || hzbRes.y != 0u) {
                    visible = false;
                    laneOccluded = true;
                  }
                }
              } else {
                let hzbRes = testBoxClipAndHzb(dynLo, dynHi, currOrigin, currCol0, currCol1, currCol2, true, false);
                if (hzbRes.y != 0u) {
                  visible = false;
                }
              }
            }
          } else if (explodeOn) {
            var cLoOv = vec3f(1.0);
            var cHiOv = vec3f(-1.0);
            if (hasGeomHalf) {
              cLoOv = lo - geomHalfInfo.xyz;
              cHiOv = hi + geomHalfInfo.xyz;
            }
            if (hasNodeCentroid) {
              if (all(cLoOv <= cHiOv)) {
                cLoOv = max(cLoOv, nodeCLo);
                cHiOv = min(cHiOv, nodeCHi);
                let midOv = 0.5 * (cLoOv + cHiOv);
                cLoOv = min(cLoOv, midOv);
                cHiOv = max(cHiOv, midOv);
              } else {
                cLoOv = nodeCLo;
                cHiOv = nodeCHi;
              }
            }
            let currShift = (cf.baseCamHighNear.xyz - cf.currCamHigh.xyz) + (cf.baseCamLowScale.xyz - cf.currCamLow.xyz);
            let frustumBox = testExplodedBoxClipAndHzbTight(
              lo,
              hi,
              instLo,
              instHi,
              cLoOv,
              cHiOv,
              relAnchor.xyz,
              rotCol0.xyz,
              rotCol1.xyz,
              rotCol2.xyz,
              currShift,
              cf.currRelativeVP,
              cf.explodeOrigin,
              cf.explodeUp,
              cf.explodeSpec,
              cf.explodeFlags,
              false,
              true
            );
            if (frustumBox.x != 0u) {
              visible = false;
            } else if (!skipNodeHzb) {
              if (!isPostPass) {
                let historyValid = (cf.sceneBases.w & 2u) != 0u;
                if (historyValid) {
                  let hzbShift = (cf.baseCamHighNear.xyz - cf.hzbCamHigh.xyz) + (cf.baseCamLowScale.xyz - cf.hzbCamLow.xyz);
                  let hzbRes = testExplodedBoxClipAndHzbTight(
                    lo,
                    hi,
                    instLo,
                    instHi,
                    cLoOv,
                    cHiOv,
                    relAnchor.xyz,
                    rotCol0.xyz,
                    rotCol1.xyz,
                    rotCol2.xyz,
                    hzbShift,
                    cf.hzbRelativeVP,
                    cf.explodeOrigin,
                    cf.explodeUp,
                    cf.explodeSpec,
                    cf.explodeFlags,
                    true,
                    true
                  );
                  if (hzbRes.x != 0u || hzbRes.y != 0u) {
                    visible = false;
                    laneOccluded = true;
                  }
                }
              } else {
                let hzbRes = testExplodedBoxClipAndHzbTight(
                  lo,
                  hi,
                  instLo,
                  instHi,
                  cLoOv,
                  cHiOv,
                  relAnchor.xyz,
                  rotCol0.xyz,
                  rotCol1.xyz,
                  rotCol2.xyz,
                  currShift,
                  cf.currRelativeVP,
                  cf.explodeOrigin,
                  cf.explodeUp,
                  cf.explodeSpec,
                  cf.explodeFlags,
                  true,
                  false
                );
                if (hzbRes.y != 0u) {
                  visible = false;
                }
              }
            }
          } else if (!(hasNodeTransform && !explodeOn && (cf.explodeFlags.x & 4u) != 0u)) {
            if (hasNodeTransform && all(lo <= hi)) {
              let safeMinScale = max(minScale, 1e-6);
              let manualPad = max(cf.explodeSpec.w, bitcast<f32>(cf.outlineInfo.z)) / safeMinScale;
              lo -= vec3f(manualPad);
              hi += vec3f(manualPad);
            }
            let frustumBox = testBoxClipAndHzb(lo, hi, currOrigin, currCol0, currCol1, currCol2, false, true);
            if (frustumBox.x != 0u) {
              visible = false;
            } else if (!skipNodeHzb) {
              if (!isPostPass) {
                let historyValid = (cf.sceneBases.w & 2u) != 0u;
                if (historyValid) {
                  let hzbOrigin = vVec4(instBase + 16u);
                  let hzbCol0 = vVec4(instBase + 20u);
                  let hzbCol1 = vVec4(instBase + 24u);
                  let hzbCol2 = vVec4(instBase + 28u);
                  let hzbRes = testBoxClipAndHzb(lo, hi, hzbOrigin, hzbCol0, hzbCol1, hzbCol2, true, true);
                  if (hzbRes.x != 0u || hzbRes.y != 0u) {
                    visible = false;
                    laneOccluded = true;
                  }
                }
              } else {
                let hzbRes = testBoxClipAndHzb(lo, hi, currOrigin, currCol0, currCol1, currCol2, true, false);
                if (hzbRes.y != 0u) {
                  visible = false;
                }
              }
            }
          }
        }
      }

      if (visible) {
        if (kind == 1u) {
          emitNode = true;
          emitChildNode = staticScene[cOff + 13u];
        } else {
          let groupIdx = staticScene[cOff + 14u];
          let groupReadyBase = staticScene[rBase + 11u];
          let groupReady = (residencyData[groupReadyBase + (groupIdx >> 5u)] & (1u << (groupIdx & 31u))) != 0u;
          let includeResident = (cf.sceneBases.w & 64u) != 0u;
          if (includeResident || !groupReady) {
            let groupPageRangesBase = cf.sceneBases.x + staticScene[rBase + 8u];
            let groupPageListBase = cf.sceneBases.x + staticScene[rBase + 9u];
            let pgStart = staticScene[groupPageRangesBase + groupIdx * 2u];
            let pgCount = staticScene[groupPageRangesBase + groupIdx * 2u + 1u];
            let pageReadyWordBase = staticScene[rBase + 10u];
            let reqAbsBase = cf.stateBases.x + visibleInstances.data[instBase + 48u];
            for (var p = 0u; p < pgCount; p++) {
              let pg = staticScene[groupPageListBase + pgStart + p];
              let pageReady = (residencyData[pageReadyWordBase + (pg >> 5u)] & (1u << (pg & 31u))) != 0u;
              if (includeResident || !pageReady) {
                atomicOr(&selectionState[reqAbsBase + (pg >> 4u)], 1u << ((pg & 15u) * 2u));
              }
              if (!pageReady) {
                recordPriorityDemand(instId, pg, leafPrio);
              }
            }
          }
          if (groupReady) {
            emitCandLen = (kindAndCount >> 2u) & 0x3fffu;
            emitFirstCluster = staticScene[cOff + 13u];
          }
        }
      }
    }
  }

  if (emitNode) {
    atomicOr(&wgNodeMask[lane >> 5u], 1u << (lane & 31u));
  }
  if (emitCandLen > 0u) {
    wgCandCount[lane] = emitCandLen;
    atomicOr(&wgCandMask[lane >> 5u], 1u << (lane & 31u));
  }

  var coalesceLeader = false;
  var occEmitDirect = false;
  if (!isPostPass) {
    let canCoalesce = walking && nodeValid;
    if (laneOccluded && canCoalesce) {
      let groupLeaderLane = lane & ~3u;
      atomicOr(&wgOccSiblings[groupLeaderLane], 1u << childIndex);
    }
    coalesceLeader = canCoalesce && (childIndex == 0u);
    occEmitDirect = !canCoalesce && laneOccluded;
  }

  workgroupBarrier();

  let nMask0 = atomicLoad(&wgNodeMask[0u]);
  let nMask1 = atomicLoad(&wgNodeMask[1u]);
  let nTotal = countOneBits(nMask0) + countOneBits(nMask1);
  if (lane == 0u && nTotal > 0u) {
    let baseIdx = atomicAdd(&outNodeQueue.header[outHeader + 3u], nTotal);
    wgNodeBase = baseIdx;
    let maxNodes = cf.counts1.x;
    if (baseIdx + nTotal > maxNodes) {
      atomicAdd(&outNodeQueue.header[outHeader + 4u], min(nTotal, baseIdx + nTotal - maxNodes));
    }
    updateOutQueueDispatch(outHeader, min(baseIdx + nTotal, maxNodes));
    let depthWord = select(20u, 21u, isPostPass);
    atomicMax(&workArena.header[depthWord], stepInfo.z);
  }

  if (lane == 0u) {
    var totalCands = 0u;
    var cm0 = atomicLoad(&wgCandMask[0u]);
    while (cm0 != 0u) {
      let b = countTrailingZeros(cm0);
      cm0 &= cm0 - 1u;
      let len = wgCandCount[b];
      wgCandCount[b] = totalCands;
      totalCands += len;
    }
    var cm1 = atomicLoad(&wgCandMask[1u]);
    while (cm1 != 0u) {
      let b = 32u + countTrailingZeros(cm1);
      cm1 &= cm1 - 1u;
      let len = wgCandCount[b];
      wgCandCount[b] = totalCands;
      totalCands += len;
    }
    if (totalCands > 0u) {
      let candHeaderWord = select(3u, 7u, isPostPass);
      let cBase = atomicAdd(&workArena.header[candHeaderWord], totalCands);
      wgCandBase = cBase;
      let maxCands = cf.counts1.y;
      if (cBase + totalCands > maxCands) {
        atomicAdd(&workArena.header[17u], min(totalCands, cBase + totalCands - maxCands));
      }
    }
  }

  var emitOccMask = 0u;
  if (!isPostPass) {
    if (coalesceLeader) {
      emitOccMask = atomicLoad(&wgOccSiblings[lane]);
    } else if (occEmitDirect) {
      emitOccMask = 1u << childIndex;
    }
    if (emitOccMask != 0u) {
      atomicOr(&wgOccMask[lane >> 5u], 1u << (lane & 31u));
    }
  }

  workgroupBarrier();

  if (emitNode) {
    let slot = wgNodeBase + ballotPrefix64(nMask0, nMask1, lane);
    if (slot < cf.counts1.x) {
      let dstWord = slot * 2u;
      outNodeQueue.data[dstWord] = visInstIdx;
      outNodeQueue.data[dstWord + 1u] = (emitChildNode & 0x0fffffffu) | (0xfu << 28u);
    }
  }

  if (emitCandLen > 0u) {
    let candPrefix = wgCandCount[lane];
    let sliceBase = select(cf.arenaOffsets.x, cf.arenaOffsets.y, isPostPass);
    let maxCands = cf.counts1.y;
    for (var i = 0u; i < emitCandLen; i++) {
      let slot = wgCandBase + candPrefix + i;
      if (slot < maxCands) {
        let dstWord = sliceBase + slot * 2u;
        workArena.data[dstWord] = visInstIdx;
        workArena.data[dstWord + 1u] = emitFirstCluster + i;
      }
    }
  }

  var oMask0 = 0u;
  var oMask1 = 0u;
  if (!isPostPass) {
    oMask0 = atomicLoad(&wgOccMask[0u]);
    oMask1 = atomicLoad(&wgOccMask[1u]);
    let oTotal = countOneBits(oMask0) + countOneBits(oMask1);
    if (lane == 0u && oTotal > 0u) {
      let oBase = atomicAdd(&workArena.header[15u], oTotal);
      wgOccBase = oBase;
      if (oBase + oTotal > cf.counts1.x) {
        atomicAdd(&workArena.header[19u], min(oTotal, oBase + oTotal - cf.counts1.x));
      }
    }
  }
  workgroupBarrier();
  if (!isPostPass && emitOccMask != 0u) {
    let oSlot = wgOccBase + ballotPrefix64(oMask0, oMask1, lane);
    if (oSlot < cf.counts1.x) {
      let dstWord = cf.arenaOffsets.z + oSlot * 2u;
      workArena.data[dstWord] = visInstIdx;
      workArena.data[dstWord + 1u] = (parentRef & 0x0fffffffu) | (emitOccMask << 28u);
    }
  }
}

@compute @workgroup_size(64)
fn nodeCullMain(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  runNodeCull(false, wid, numGroups, lane);
}

@compute @workgroup_size(64)
fn nodeCullPost(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  runNodeCull(true, wid, numGroups, lane);
}
