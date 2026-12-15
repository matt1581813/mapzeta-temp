// Queue/arena header reset and indirect dispatch parameter writer (kept separate to prevent INDIRECT + read_write STORAGE aliasing).
struct DispatchFrame {
  pad0: array<vec4f, 21>,
  counts0: vec4u,
  counts1: vec4u,
  sceneBases: vec4u,
  pad1: array<vec4u, 12>,
}

@group(0) @binding(0) var<uniform> df: DispatchFrame;
@group(0) @binding(1) var<storage, read> srcArena: array<u32>;
@group(0) @binding(2) var<storage, read_write> dstIndirect: array<u32>;
@group(0) @binding(3) var<storage, read> srcHzbState: array<u32>;

@group(1) @binding(0) var<storage, read_write> queueHeaderA: array<u32>;
@group(1) @binding(1) var<storage, read_write> queueHeaderB: array<u32>;

@group(2) @binding(0) var<storage, read_write> workArenaClear: array<u32>;
@group(2) @binding(1) var<storage, read_write> visInstancesClear: array<u32>;

fn computeLinearDispatch(itemCount: u32, maxWgDim: u32) -> vec4u {
  let groups = (itemCount + 63u) >> 6u;
  if (groups == 0u) {
    return vec4u(0u, 0u, 1u, 0u);
  }
  let wx = min(groups, maxWgDim);
  let wy = (groups + wx - 1u) / wx;
  return vec4u(wx, wy, 1u, 0u);
}

fn writeDispatchRecord(slot: u32, dims: vec4u) {
  let base = df.counts0.z * 12u + slot * 4u;
  dstIndirect[base] = dims.x;
  dstIndirect[base + 1u] = dims.y;
  dstIndirect[base + 2u] = dims.z;
  dstIndirect[base + 3u] = dims.w;
}

fn clearBothQueueHeaders(lane: u32) {
  if (lane < 25u) {
    let h = lane * 16u;
    queueHeaderA[h] = 0u;
    queueHeaderA[h + 1u] = 0u;
    queueHeaderA[h + 2u] = 1u;
    queueHeaderA[h + 3u] = 0u;
    queueHeaderA[h + 4u] = 0u;
    queueHeaderB[h] = 0u;
    queueHeaderB[h + 1u] = 0u;
    queueHeaderB[h + 2u] = 1u;
    queueHeaderB[h + 3u] = 0u;
    queueHeaderB[h + 4u] = 0u;
  }
}

@compute @workgroup_size(32)
fn resetMainHeaders(@builtin(local_invocation_index) lane: u32) {
  clearBothQueueHeaders(lane);
  if (lane < 24u) {
    workArenaClear[lane] = 0u;
  }
  if (lane < 2u) {
    visInstancesClear[lane] = 0u;
  }
}

@compute @workgroup_size(32)
fn resetPostAndPrepare(@builtin(local_invocation_index) lane: u32) {
  clearBothQueueHeaders(lane);
  if (lane == 0u) {
    let maxWgDim = df.counts1.w;
    let occInstCount = min(srcArena[11u], df.counts1.z);
    let occNodeCount = min(srcArena[15u], df.counts1.x);
    writeDispatchRecord(2u, computeLinearDispatch(occInstCount + occNodeCount, maxWgDim));
  }
}

@compute @workgroup_size(1)
fn prepareStageDispatches() {
  let maxWgDim = df.counts1.w;
  let mainCandCount = min(srcArena[3u], df.counts1.y);
  let postCandCount = min(srcArena[7u], df.counts1.y);
  let glassCandCount = select(0u, min(srcHzbState[2u], df.counts0.w), (df.sceneBases.w & 4u) != 0u);
  let occInstCount = min(srcArena[11u], df.counts1.z);
  let occNodeCount = min(srcArena[15u], df.counts1.x);

  writeDispatchRecord(0u, computeLinearDispatch(mainCandCount, maxWgDim));
  writeDispatchRecord(2u, computeLinearDispatch(occInstCount + occNodeCount, maxWgDim));
  writeDispatchRecord(3u, computeLinearDispatch(postCandCount + glassCandCount, maxWgDim));
  writeDispatchRecord(11u, computeLinearDispatch(occNodeCount, maxWgDim));
}
