// Shared Nanite GPU culling compute ABI structs, 64-lane ballot prefix sum, and linear 2D dispatch helper.
// Compute-only (contains atomic queue/arena structs); prepended with naniteClusterAbi.wgsl where needed.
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

fn ballotPrefix64(mask0: u32, mask1: u32, lane: u32) -> u32 {
  let c0 = countOneBits(mask0);
  let bit = lane & 31u;
  let below = select(0u, (1u << bit) - 1u, bit != 0u);
  if (lane < 32u) {
    return countOneBits(mask0 & below);
  }
  return c0 + countOneBits(mask1 & below);
}

fn computeLinearDispatch64(itemCount: u32, maxWgDim: u32) -> vec4u {
  let groups = (itemCount + 63u) >> 6u;
  if (groups == 0u) {
    return vec4u(0u, 0u, 1u, 0u);
  }
  let wx = min(groups, maxWgDim);
  let wy = (groups + wx - 1u) / wx;
  return vec4u(wx, wy, 1u, 0u);
}
