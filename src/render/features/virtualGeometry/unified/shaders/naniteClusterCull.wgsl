// Cluster-level monotonic LOD + frustum + Two-Pass Reverse-Z HZB culling & bin counting (WebGPU 1.0 Core).
// Prepended with naniteHzbSample.wgsl (which uses binding 8 pyramid).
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
  // x: outlineRefsWord, y: maxOutlineClusters, z: reserved, w: reserved
  outlineInfo: vec4u,
}

struct ClusterRecord {
  aabbMin: vec3f,
  chunkWordOffset: u32,
  aabbMax: vec3f,
  packedBankCounts: u32,
  ownerPageSlot: u32,
  pageLocalCluster: u32,
  reserved0: u32,
  reserved1: u32,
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
@group(0) @binding(1) var<storage, read> visibleInstances: VisibleInstancesRead;
@group(0) @binding(2) var<storage, read> staticScene: array<u32>;
@group(0) @binding(3) var<storage, read> residencyData: array<u32>;
@group(0) @binding(4) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(5) var<storage, read_write> workArena: WorkArena;
@group(0) @binding(6) var<storage, read_write> hzbState: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> selectionState: array<atomic<u32>>;
@group(0) @binding(8) var pyramid: texture_2d<f32>;

var<workgroup> wgTriTotals: array<atomic<u32>, 5>;
var<workgroup> wgAccMask: array<atomic<u32>, 2>;
var<workgroup> wgPostMask: array<atomic<u32>, 2>;
var<workgroup> wgGlassMask: array<atomic<u32>, 2>;
var<workgroup> wgOutlineMask: array<atomic<u32>, 2>;
var<workgroup> wgAccBase: u32;
var<workgroup> wgPostBase: u32;
var<workgroup> wgGlassBase: u32;
var<workgroup> wgOutlineBase: u32;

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

fn initWgStats(lane: u32) {
  if (lane < 5u) {
    atomicStore(&wgTriTotals[lane], 0u);
  }
  if (lane < 2u) {
    atomicStore(&wgAccMask[lane], 0u);
    atomicStore(&wgPostMask[lane], 0u);
    atomicStore(&wgGlassMask[lane], 0u);
    atomicStore(&wgOutlineMask[lane], 0u);
  }
  workgroupBarrier();
}

fn flushWgTriTotals(lane: u32) {
  if (lane < 5u) {
    let v = atomicLoad(&wgTriTotals[lane]);
    if (v != 0u) {
      atomicAdd(&hzbState[8u + lane], v);
    }
  }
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

fn computeClusterBin(rec: ClusterRecord, cullMode: u32) -> u32 {
  let bank = rec.packedBankCounts & 0xffu;
  let triBand = (rec.packedBankCounts >> 19u) & 0x3u;
  return bank * 9u + (cullMode & 3u) * 3u + triBand;
}

fn evalClusterLodVisible(
  visInstIdx: u32,
  localCluster: u32,
  outPage: ptr<function, u32>,
  outClusterSlot: ptr<function, u32>
) -> bool {
  let instBase = visInstIdx * 52u;
  let resSlot = visibleInstances.data[instBase + 47u];
  let rBase = resSlot * 24u;
  let clusterSlotBase = staticScene[rBase + 14u];
  let slot = residencyData[clusterSlotBase + localCluster];
  if (slot == 0xffffffffu) {
    return false;
  }

  let relAnchor = vVec4(instBase + 32u);
  let rotCol0 = vVec4(instBase + 36u);
  let rotCol1 = vVec4(instBase + 40u);
  let rotCol2 = vVec4(instBase + 44u);
  let cBase = cf.sceneBases.x + staticScene[rBase + 6u] + localCluster * 8u;
  let cs = vec4f(
    relAnchor.xyz +
      rotCol0.xyz * sFloat(cBase) +
      rotCol1.xyz * sFloat(cBase + 1u) +
      rotCol2.xyz * sFloat(cBase + 2u),
    sFloat(cBase + 3u) * relAnchor.w
  );
  if (!isSphereVisiblePlanes(cf.planes, cs)) {
    return false;
  }
  let streamingLeafBase = staticScene[rBase + 13u];
  let isLeaf = (residencyData[streamingLeafBase + (localCluster >> 5u)] & (1u << (localCluster & 31u))) != 0u;
  let ortho = (cf.sceneBases.w & 1u) != 0u;
  let effectiveScale = max(cf.baseCamLowScale.w * rotCol0.w, 1e-12);
  if (!isLeaf && !(projectedEdgeScales(cs, cf.baseCamHighNear.w, cf.forwardBudget.xyz, ortho).x > effectiveScale * sFloat(cBase + 4u))) {
    return false;
  }
  *outPage = staticScene[cBase + 5u];
  *outClusterSlot = slot;
  return true;
}

fn resolvePrevalidatedPostCluster(
  visInstIdx: u32,
  localCluster: u32,
  outPage: ptr<function, u32>,
  outClusterSlot: ptr<function, u32>
) -> bool {
  let instBase = visInstIdx * 52u;
  let resSlot = visibleInstances.data[instBase + 47u];
  let rBase = resSlot * 24u;
  let clusterSlotBase = staticScene[rBase + 14u];
  let slot = residencyData[clusterSlotBase + localCluster];
  if (slot == 0xffffffffu) {
    return false;
  }
  let cBase = cf.sceneBases.x + staticScene[rBase + 6u] + localCluster * 8u;
  *outPage = staticScene[cBase + 5u];
  *outClusterSlot = slot;
  return true;
}

fn markResidentAndHistory(instBase: u32, pg: u32, localCluster: u32) -> u32 {
  let flags = cf.sceneBases.w;
  if ((flags & 64u) != 0u) {
    let reqAbsBase = cf.stateBases.x + visibleInstances.data[instBase + 48u];
    atomicOr(&selectionState[reqAbsBase + (pg >> 4u)], 2u << ((pg & 15u) * 2u));
  }
  let wIdx = localCluster >> 5u;
  let cBit = 1u << (localCluster & 31u);
  let histRel = visibleInstances.data[instBase + 49u];
  var wasPrev = false;
  if ((flags & 8u) != 0u) {
    wasPrev = (atomicLoad(&selectionState[cf.stateBases.y + histRel + wIdx]) & cBit) != 0u;
  }
  if ((flags & 16u) != 0u) {
    atomicOr(&selectionState[cf.stateBases.z + histRel + wIdx], cBit);
  }
  return select(0x80000000u, 0u, wasPrev);
}

@compute @workgroup_size(64)
fn cullClustersMain(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let candCount = min(atomicLoad(&workArena.header[3u]), cf.counts1.y);
  initWgStats(lane);

  let idx = (wid.y * numGroups.x + wid.x) * 64u + lane;
  var acceptOpaque = false;
  var acceptPost = false;
  var acceptGlass = false;
  var acceptOutline = false;
  var packedX = 0u;
  var packedY = 0u;
  var glassPackedX = 0u;
  var glassPackedY = 0u;
  var outlinePackedX = 0u;
  var outlinePackedY = 0u;
  var acceptBin = 0u;
  var acceptTri = 0u;
  var glassTri = 0u;
  var candVisInst = 0u;
  var candLocalCluster = 0u;
  var candInstBase = 0u;
  var candPg = 0u;

  if (idx < candCount) {
    let cWord = cf.arenaOffsets.x + idx * 2u;
    let visInstIdx = workArena.data[cWord];
    let localCluster = workArena.data[cWord + 1u];
    var pg = 0u;
    var clusterSlot = 0u;
    if (evalClusterLodVisible(visInstIdx, localCluster, &pg, &clusterSlot)) {
      let instBase = visInstIdx * 52u;
      let instFlags = visibleInstances.data[instBase + 50u];
      let cullMode = instFlags & 3u;
      let isBlend = (instFlags & 4u) != 0u;
      let isAlphaZero = (instFlags & 8u) != 0u;
      let isMixed = (instFlags & 16u) != 0u;
      let hasOutline = (instFlags & 32u) != 0u;
      let rec = clusterDirectory[clusterSlot];
      let triCount = (rec.packedBankCounts >> 8u) & 0xffu;

      let wantsGlass = (isBlend || isMixed) && (cf.sceneBases.w & 4u) != 0u && (!isAlphaZero || isMixed);
      let wantsOpaque = (!isBlend || isMixed) && (!isAlphaZero || isMixed);
      let wantsOutline = (cf.sceneBases.w & 128u) != 0u && hasOutline;

      var frustumVisible = true;
      if (wantsOpaque || wantsOutline) {
        let currOrigin = vVec4(instBase);
        let currCol0 = vVec4(instBase + 4u);
        let currCol1 = vVec4(instBase + 8u);
        let currCol2 = vVec4(instBase + 12u);
        let frustumBox = testBoxClipAndHzb(
          rec.aabbMin,
          rec.aabbMax,
          currOrigin,
          currCol0,
          currCol1,
          currCol2,
          false,
          true
        );
        frustumVisible = frustumBox.x == 0u;
      }

      if (wantsOutline && frustumVisible) {
        let instanceId = bitcast<u32>(vVec4(instBase + 40u).w);
        acceptOutline = true;
        outlinePackedX = clusterSlot;
        outlinePackedY = instanceId;
        atomicOr(&wgOutlineMask[lane >> 5u], 1u << (lane & 31u));
      }

      if (wantsGlass && frustumVisible) {
        acceptGlass = true;
        glassPackedX = clusterSlot;
        glassPackedY = visInstIdx;
        candInstBase = instBase;
        candPg = pg;
        glassTri = triCount;
        atomicOr(&wgGlassMask[lane >> 5u], 1u << (lane & 31u));
      }

      if (wantsOpaque) {
        atomicAdd(&wgTriTotals[0u], triCount);
        if (frustumVisible) {
          var occluded = false;
          if ((cf.sceneBases.w & 2u) != 0u) {
            let hzbOrigin = vVec4(instBase + 16u);
            let hzbCol0 = vVec4(instBase + 20u);
            let hzbCol1 = vVec4(instBase + 24u);
            let hzbCol2 = vVec4(instBase + 28u);
            let hzbRes = testBoxClipAndHzb(
              rec.aabbMin,
              rec.aabbMax,
              hzbOrigin,
              hzbCol0,
              hzbCol1,
              hzbCol2,
              true,
              true
            );
            occluded = hzbRes.x != 0u || hzbRes.y != 0u;
          }
          if (occluded) {
            acceptPost = true;
            candVisInst = visInstIdx;
            candLocalCluster = localCluster;
            atomicOr(&wgPostMask[lane >> 5u], 1u << (lane & 31u));
          } else {
            let bin = computeClusterBin(rec, cullMode);
            if (bin < cf.counts0.y) {
              let newlyBit = markResidentAndHistory(instBase, pg, localCluster);
              let instanceId = bitcast<u32>(vVec4(instBase + 40u).w);
              acceptOpaque = true;
              packedX = clusterSlot | newlyBit;
              packedY = instanceId;
              acceptBin = bin;
              acceptTri = triCount;
              atomicOr(&wgAccMask[lane >> 5u], 1u << (lane & 31u));
            }
          }
        }
      }
    }
  }

  workgroupBarrier();

  let m0 = atomicLoad(&wgAccMask[0u]);
  let m1 = atomicLoad(&wgAccMask[1u]);
  let p0 = atomicLoad(&wgPostMask[0u]);
  let p1 = atomicLoad(&wgPostMask[1u]);
  let g0 = atomicLoad(&wgGlassMask[0u]);
  let g1 = atomicLoad(&wgGlassMask[1u]);
  let o0 = atomicLoad(&wgOutlineMask[0u]);
  let o1 = atomicLoad(&wgOutlineMask[1u]);

  if (lane == 0u) {
    var selUsed = 0u;
    var selOverflow = 0u;
    let accTotal = countOneBits(m0) + countOneBits(m1);
    if (accTotal > 0u) {
      let aBase = atomicAdd(&hzbState[0u], accTotal);
      wgAccBase = aBase;
      let writtenAcc = select(0u, min(accTotal, cf.counts0.w - aBase), aBase < cf.counts0.w);
      selUsed += writtenAcc;
      selOverflow += accTotal - writtenAcc;
    }
    let postTotal = countOneBits(p0) + countOneBits(p1);
    if (postTotal > 0u) {
      let pBase = atomicAdd(&workArena.header[7u], postTotal);
      wgPostBase = pBase;
      let writtenPost = select(0u, min(postTotal, cf.counts1.y - pBase), pBase < cf.counts1.y);
      if (writtenPost > 0u) {
        atomicAdd(&hzbState[1u], writtenPost);
      }
      let ovPost = postTotal - writtenPost;
      if (ovPost > 0u) {
        atomicAdd(&workArena.header[17u], ovPost);
      }
    }
    let glassTotal = countOneBits(g0) + countOneBits(g1);
    if (glassTotal > 0u) {
      let gBase = atomicAdd(&hzbState[2u], glassTotal);
      wgGlassBase = gBase;
      let writtenGlass = select(0u, min(glassTotal, cf.counts0.w - gBase), gBase < cf.counts0.w);
      selUsed += writtenGlass;
      selOverflow += glassTotal - writtenGlass;
    }
    let outlineTotal = countOneBits(o0) + countOneBits(o1);
    if (outlineTotal > 0u) {
      wgOutlineBase = atomicAdd(&hzbState[6u], outlineTotal);
    }
    if (selUsed > 0u) {
      atomicAdd(&selectionState[0u], selUsed);
    }
    if (selOverflow > 0u) {
      atomicAdd(&selectionState[1u], selOverflow);
    }
  }
  workgroupBarrier();

  if (acceptOpaque) {
    let slot = wgAccBase + ballotPrefix64(m0, m1, lane);
    if (slot < cf.counts0.w) {
      let aWord = cf.arenaOffsets2.x + slot * 2u;
      workArena.data[aWord] = packedX;
      workArena.data[aWord + 1u] = packedY;
      atomicAdd(&hzbState[16u + acceptBin], 1u);
      atomicAdd(&wgTriTotals[1u], acceptTri);
    }
  } else if (acceptPost) {
    let pSlot = wgPostBase + ballotPrefix64(p0, p1, lane);
    if (pSlot < cf.counts1.y) {
      let pWord = cf.arenaOffsets.y + pSlot * 2u;
      workArena.data[pWord] = candVisInst;
      workArena.data[pWord + 1u] = candLocalCluster | 0x80000000u;
    }
  }
  if (acceptGlass) {
    let gSlot = wgGlassBase + ballotPrefix64(g0, g1, lane);
    if (gSlot < cf.counts0.w) {
      let gWord = cf.arenaOffsets2.y + gSlot * 2u;
      workArena.data[gWord] = glassPackedX;
      workArena.data[gWord + 1u] = glassPackedY;
      if ((cf.sceneBases.w & 64u) != 0u) {
        let reqAbsBase = cf.stateBases.x + visibleInstances.data[candInstBase + 48u];
        atomicOr(&selectionState[reqAbsBase + (candPg >> 4u)], 2u << ((candPg & 15u) * 2u));
      }
      atomicAdd(&wgTriTotals[3u], glassTri);
    }
  }
  if (acceptOutline) {
    let oSlot = wgOutlineBase + ballotPrefix64(o0, o1, lane);
    if (oSlot < cf.outlineInfo.y) {
      let oWord = cf.outlineInfo.x + oSlot * 2u;
      workArena.data[oWord] = outlinePackedX;
      workArena.data[oWord + 1u] = outlinePackedY;
    }
  }

  workgroupBarrier();
  flushWgTriTotals(lane);
}

@compute @workgroup_size(64)
fn cullPostAndGlass(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let postCandCount = min(atomicLoad(&workArena.header[7u]), cf.counts1.y);
  let hasGlass = (cf.sceneBases.w & 4u) != 0u;
  let glassCount = select(0u, min(atomicLoad(&hzbState[2u]), cf.counts0.w), hasGlass);
  initWgStats(lane);

  let idx = (wid.y * numGroups.x + wid.x) * 64u + lane;
  var acceptPost = false;
  var acceptGlass = false;
  var packedX = 0u;
  var packedY = 0u;
  var acceptBin = 0u;
  var acceptTri = 0u;

  if (idx < postCandCount) {
    let cWord = cf.arenaOffsets.y + idx * 2u;
    let visInstIdx = workArena.data[cWord];
    let rawLocal = workArena.data[cWord + 1u];
    let lodPassed = (rawLocal & 0x80000000u) != 0u;
    let localCluster = rawLocal & 0x7fffffffu;
    var pg = 0u;
    var clusterSlot = 0u;
    var valid = false;
    if (lodPassed) {
      valid = resolvePrevalidatedPostCluster(visInstIdx, localCluster, &pg, &clusterSlot);
    } else {
      valid = evalClusterLodVisible(visInstIdx, localCluster, &pg, &clusterSlot);
    }
    if (valid) {
      let instBase = visInstIdx * 52u;
      let instFlags = visibleInstances.data[instBase + 50u];
      if ((instFlags & 4u) == 0u || (instFlags & 16u) != 0u) {
        let rec = clusterDirectory[clusterSlot];
        let currOrigin = vVec4(instBase);
        let currCol0 = vVec4(instBase + 4u);
        let currCol1 = vVec4(instBase + 8u);
        let currCol2 = vVec4(instBase + 12u);
        let hzbRes = testBoxClipAndHzb(
          rec.aabbMin,
          rec.aabbMax,
          currOrigin,
          currCol0,
          currCol1,
          currCol2,
          true,
          false
        );
        if (hzbRes.y == 0u) {
          let bin = computeClusterBin(rec, instFlags & 3u);
          if (bin < cf.counts0.y) {
            let newlyBit = markResidentAndHistory(instBase, pg, localCluster);
            let instanceId = bitcast<u32>(vVec4(instBase + 40u).w);
            acceptPost = true;
            packedX = clusterSlot | newlyBit;
            packedY = instanceId;
            acceptBin = bin;
            acceptTri = (rec.packedBankCounts >> 8u) & 0xffu;
            atomicOr(&wgPostMask[lane >> 5u], 1u << (lane & 31u));
          }
        }
      }
    }
  } else if (idx < postCandCount + glassCount) {
    let gIdx = idx - postCandCount;
    let gWord = cf.arenaOffsets2.y + gIdx * 2u;
    let clusterSlot = workArena.data[gWord];
    let visInstIdx = workArena.data[gWord + 1u];
    let instBase = visInstIdx * 52u;
    let rec = clusterDirectory[clusterSlot];
    let currOrigin = vVec4(instBase);
    let currCol0 = vVec4(instBase + 4u);
    let currCol1 = vVec4(instBase + 8u);
    let currCol2 = vVec4(instBase + 12u);
    let hzbRes = testBoxClipAndHzb(
      rec.aabbMin,
      rec.aabbMax,
      currOrigin,
      currCol0,
      currCol1,
      currCol2,
      true,
      false
    );
    if (hzbRes.y == 0u) {
      let cullMode = visibleInstances.data[instBase + 50u] & 3u;
      let bin = computeClusterBin(rec, cullMode);
      if (bin < cf.counts0.y) {
        acceptGlass = true;
        packedX = clusterSlot;
        packedY = bitcast<u32>(vVec4(instBase + 40u).w);
        acceptBin = bin;
        acceptTri = (rec.packedBankCounts >> 8u) & 0xffu;
        atomicOr(&wgGlassMask[lane >> 5u], 1u << (lane & 31u));
      }
    }
  }

  workgroupBarrier();

  let p0 = atomicLoad(&wgPostMask[0u]);
  let p1 = atomicLoad(&wgPostMask[1u]);
  let g0 = atomicLoad(&wgGlassMask[0u]);
  let g1 = atomicLoad(&wgGlassMask[1u]);

  if (lane == 0u) {
    let postTotal = countOneBits(p0) + countOneBits(p1);
    if (postTotal > 0u) {
      let pBase = atomicAdd(&hzbState[3u], postTotal);
      wgPostBase = pBase;
      let writtenPost = select(0u, min(postTotal, cf.counts0.w - pBase), pBase < cf.counts0.w);
      if (writtenPost > 0u) {
        atomicAdd(&selectionState[0u], writtenPost);
      }
      let ovPost = postTotal - writtenPost;
      if (ovPost > 0u) {
        atomicAdd(&selectionState[1u], ovPost);
      }
    }
    let glassTotal = countOneBits(g0) + countOneBits(g1);
    if (glassTotal > 0u) {
      wgGlassBase = atomicAdd(&hzbState[4u], glassTotal);
    }
  }
  workgroupBarrier();

  if (acceptPost) {
    let slot = wgPostBase + ballotPrefix64(p0, p1, lane);
    if (slot < cf.counts0.w) {
      let aWord = cf.arenaOffsets2.x + slot * 2u;
      workArena.data[aWord] = packedX;
      workArena.data[aWord + 1u] = packedY;
      atomicAdd(&hzbState[16u + 2u * cf.counts0.z + acceptBin], 1u);
      atomicAdd(&wgTriTotals[2u], acceptTri);
    }
  } else if (acceptGlass) {
    let slot = wgGlassBase + ballotPrefix64(g0, g1, lane);
    if (slot < cf.counts0.w) {
      let aWord = cf.stateBases.w + slot * 2u;
      workArena.data[aWord] = packedX;
      workArena.data[aWord + 1u] = packedY;
      atomicAdd(&hzbState[16u + 4u * cf.counts0.z + acceptBin], 1u);
      atomicAdd(&wgTriTotals[4u], acceptTri);
    }
  }

  workgroupBarrier();
  flushWgTriTotals(lane);
}
