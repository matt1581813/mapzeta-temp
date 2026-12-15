// 3-phase binned scatter and phase dispatch allocation for HZB occlusion culling.
struct HzbParams {
  // x: totalBins, y: maxBins, z: maxVisible, w: phase
  info0: vec4u,
  // x: acceptedWordOffset, y: maxWgDim, z: glassAcceptedWordOffset, w: hasGlass
  info1: vec4u,
  hzbDims: array<vec4u, 4>,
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

struct InstanceRecord {
  color: vec4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
  info: vec4u,
}

struct WorkArenaRead {
  header: array<u32, 32>,
  data: array<u32>,
}

@group(0) @binding(0) var<uniform> hzbParams: HzbParams;
@group(0) @binding(1) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(2) var<storage, read> instances: array<InstanceRecord>;
@group(0) @binding(3) var<storage, read_write> phaseHzbState: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read> acceptedArena: WorkArenaRead;
@group(0) @binding(5) var<storage, read_write> binWords: array<u32>;
@group(0) @binding(6) var<storage, read_write> binnedRefs: array<vec2u>;
@group(1) @binding(0) var<storage, read_write> indirectArgs: array<u32>;

fn dispatchDims(count: u32, maxWgDim: u32) -> vec4u {
  let groups = (count + 63u) >> 6u;
  if (groups == 0u) {
    return vec4u(0u, 0u, 1u, 0u);
  }
  let wx = min(groups, maxWgDim);
  let wy = (groups + wx - 1u) / wx;
  return vec4u(wx, wy, 1u, 0u);
}

fn writeDispatchSlot(slotOffset: u32, dims: vec4u) {
  let word = hzbParams.info0.y * 12u + slotOffset * 4u;
  indirectArgs[word] = dims.x;
  indirectArgs[word + 1u] = dims.y;
  indirectArgs[word + 2u] = dims.z;
  indirectArgs[word + 3u] = dims.w;
}

fn emitBinIndirect(phase: u32, bin: u32, totalBins: u32, maxBins: u32, maxVisible: u32) {
  let countWord = 16u + phase * 2u * maxBins + bin;
  let count = atomicLoad(&phaseHzbState[countWord]);
  let isGlass = phase == 2u;
  // Opaque Main (0) + Post (1) share [0, 2 * maxVisible) via phaseHzbState[5u] (fits 21-bit VisBuffer refIdx).
  // Glass (2) uses [2 * maxVisible, 3 * maxVisible) via phaseHzbState[7u] so cross-phase totals never overflow.
  let regionBase = select(0u, 2u * maxVisible, isGlass);
  let regionLimit = select(2u * maxVisible, maxVisible, isGlass);
  var first = regionBase;
  var safeCount = 0u;
  if (count != 0u) {
    var relFirst = 0u;
    if (isGlass) {
      relFirst = atomicAdd(&phaseHzbState[7u], count);
    } else {
      relFirst = atomicAdd(&phaseHzbState[5u], count);
    }
    if (relFirst < regionLimit) {
      safeCount = min(count, regionLimit - relFirst);
      first = regionBase + relFirst;
    }
  }
  if (safeCount != count) {
    atomicStore(&phaseHzbState[countWord], safeCount);
  }
  let phaseBin = phase * totalBins + bin;
  binWords[phaseBin] = first;
  let band = bin % 3u;
  let triCap = select(select(32u, 64u, band == 1u), 128u, band == 2u);
  let argWord = phaseBin * 4u;
  indirectArgs[argWord] = triCap * 3u;
  indirectArgs[argWord + 1u] = safeCount;
  indirectArgs[argWord + 2u] = phaseBin << 9u;
  indirectArgs[argWord + 3u] = 0u;
}

fn scatterItem(phase: u32, aWord: u32) {
  let item = vec2u(acceptedArena.data[aWord], acceptedArena.data[aWord + 1u]);
  let slot = item.x & 0x7fffffffu;
  let rec = clusterDirectory[slot];
  let bank = rec.packedBankCounts & 0xffu;
  let triBand = (rec.packedBankCounts >> 19u) & 0x3u;
  let cullMode = instances[item.y].info.y & 0x3u;
  let bin = bank * 9u + cullMode * 3u + triBand;
  if (bin >= hzbParams.info0.x) {
    return;
  }
  let maxBins = hzbParams.info0.y;
  let maxCount = atomicLoad(&phaseHzbState[16u + phase * 2u * maxBins + bin]);
  let cursor = atomicAdd(&phaseHzbState[16u + (phase * 2u + 1u) * maxBins + bin], 1u);
  if (cursor >= maxCount) {
    return;
  }
  let phaseBin = phase * hzbParams.info0.x + bin;
  let dst = binWords[phaseBin] + cursor;
  let totalCap = hzbParams.info0.z * 3u;
  if (dst < totalCap) {
    binnedRefs[dst] = item;
  }
}

@compute @workgroup_size(64)
fn allocatePhaseBins(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let bin = (group.y * numGroups.x + group.x) * 64u + lane;
  let totalBins = hzbParams.info0.x;
  let maxBins = hzbParams.info0.y;
  let maxVisible = hzbParams.info0.z;
  let phase = hzbParams.info0.w;
  let maxWgDim = hzbParams.info1.y;

  if (bin == 0u) {
    if (phase == 0u) {
      let mainCount = min(atomicLoad(&phaseHzbState[0u]), maxVisible);
      atomicStore(&phaseHzbState[0u], mainCount);
      writeDispatchSlot(1u, dispatchDims(mainCount, maxWgDim));
      let outlineCount = min(atomicLoad(&phaseHzbState[6u]), 8192u);
      atomicStore(&phaseHzbState[6u], outlineCount);
      writeDispatchSlot(12u, vec4u(384u, outlineCount, 0u, 0u));
    } else if (phase == 1u) {
      let postCount = min(atomicLoad(&phaseHzbState[3u]), maxVisible);
      atomicStore(&phaseHzbState[3u], postCount);
      let glassCount = min(atomicLoad(&phaseHzbState[2u]), maxVisible);
      writeDispatchSlot(4u, dispatchDims(glassCount, maxWgDim));
      writeDispatchSlot(5u, dispatchDims(postCount, maxWgDim));
      for (var d = 0u; d < 4u; d++) {
        let dims = select(vec4u(0u, 0u, 1u, 0u), hzbParams.hzbDims[d], postCount > 0u);
        writeDispatchSlot(6u + d, dims);
      }
    } else {
      let glassAccepted = min(atomicLoad(&phaseHzbState[4u]), maxVisible);
      atomicStore(&phaseHzbState[4u], glassAccepted);
      writeDispatchSlot(10u, dispatchDims(glassAccepted, maxWgDim));
    }
  }

  if (bin >= totalBins) {
    return;
  }

  emitBinIndirect(phase, bin, totalBins, maxBins, maxVisible);
}

@compute @workgroup_size(64)
fn scatterPhaseBins(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let idx = (group.y * numGroups.x + group.x) * 64u + lane;
  let phase = hzbParams.info0.w;
  let countSlot = select(select(0u, 3u, phase == 1u), 4u, phase == 2u);
  let count = min(atomicLoad(&phaseHzbState[countSlot]), hzbParams.info0.z);
  if (idx >= count) {
    return;
  }
  scatterItem(phase, hzbParams.info1.x + idx * 2u);
}

@compute @workgroup_size(64)
fn allocatePostAndGlassBins(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let bin = (group.y * numGroups.x + group.x) * 64u + lane;
  let totalBins = hzbParams.info0.x;
  let maxBins = hzbParams.info0.y;
  let maxVisible = hzbParams.info0.z;
  let maxWgDim = hzbParams.info1.y;
  let hasGlass = hzbParams.info1.w != 0u;

  if (bin == 0u) {
    let postCount = min(atomicLoad(&phaseHzbState[3u]), maxVisible);
    atomicStore(&phaseHzbState[3u], postCount);
    var glassAccepted = 0u;
    if (hasGlass) {
      glassAccepted = min(atomicLoad(&phaseHzbState[4u]), maxVisible);
      atomicStore(&phaseHzbState[4u], glassAccepted);
    }
    writeDispatchSlot(5u, dispatchDims(postCount + glassAccepted, maxWgDim));
    for (var d = 0u; d < 4u; d++) {
      let dims = select(vec4u(0u, 0u, 1u, 0u), hzbParams.hzbDims[d], postCount > 0u);
      writeDispatchSlot(6u + d, dims);
    }
  }

  if (bin >= totalBins) {
    return;
  }

  emitBinIndirect(1u, bin, totalBins, maxBins, maxVisible);
  if (hasGlass) {
    emitBinIndirect(2u, bin, totalBins, maxBins, maxVisible);
  }
}

@compute @workgroup_size(64)
fn scatterPostAndGlassBins(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let idx = (group.y * numGroups.x + group.x) * 64u + lane;
  let maxVisible = hzbParams.info0.z;
  let postCount = min(atomicLoad(&phaseHzbState[3u]), maxVisible);
  let hasGlass = hzbParams.info1.w != 0u;
  let glassCount = select(0u, min(atomicLoad(&phaseHzbState[4u]), maxVisible), hasGlass);

  if (idx < postCount) {
    scatterItem(1u, hzbParams.info1.x + idx * 2u);
  } else if (idx < postCount + glassCount) {
    scatterItem(2u, hzbParams.info1.z + (idx - postCount) * 2u);
  }
}
