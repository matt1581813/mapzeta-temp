// A workgroup owns one component. Only the active-ID list is dispatched.
var<workgroup> componentSelection: Selection;
var<workgroup> listLength: atomic<u32>;
var<workgroup> fineSelected: atomic<u32>;

// One pair per BANK-local selection component: authored list count word and authored count.
@group(1) @binding(0) var<storage, read> rootCoverage: array<vec2u>;
@group(1) @binding(1) var<storage, read_write> rootLists: array<u32>;

fn loadComponentSelection(lane: u32, activeIndex: u32) -> Selection {
  if (lane == 0u) {
    let component = ready[1u + activeIndex];
    let record = 1u + ready[0] + component * 8u;
    let offsets = vec4u(ready[record], ready[record + 1u], ready[record + 2u], ready[record + 3u]);
    componentSelection = Selection(
      vec4u(ready[record + 4u], ready[record + 5u], data[offsets.x], data[offsets.x + 1u]),
      vec3u(data[offsets.x + 2u], data[offsets.x + 3u], data[offsets.x + 4u]),
      data[offsets.x + 15u],
      vec3f(bitcast<f32>(ready[record + 6u]), bitcast<f32>(ready[record + 7u]), view.quality.z),
      offsets.z + data[offsets.x + 1u] * 4u,
      offsets
    );
  }
  // Explicitly uniform parameters keep hierarchy barriers and whole-cut hysteresis uniform for every lane.
  return workgroupUniformLoad(&componentSelection);
}

@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) work: vec3u) {
  selectNativeLod(lane, loadComponentSelection(lane, work.x));
}

fn writeClusterList(lane: u32, work: vec3u, includeResident: bool, trackFine: bool) -> Selection {
  let p = loadComponentSelection(lane, work.x);
  let count = p.slotsCounts.w;
  let destination = p.slotsCounts.y * count;
  let source = chooseNativeLod(lane, p, includeResident);
  let clusterBase = loadData(p, 6);
  var hasFine = false;
  // The workgroup counter starts at zero for every dispatch. Preserve the dense history mask
  // while writing only selected clusters to the consumer's [count, ordinal/firstIndex/indexCount...] list.
  for (var c = lane; c < count; c += 64u) {
    let selected = loadMask(p, source + c);
    storeMask(p, destination + c, selected);
    if (selected != 0u) {
      let entry = 1u + atomicAdd(&listLength, 1u) * 3u;
      let cluster = clusterBase + c * 12u;
      let page = loadData(p, cluster + 10u);
      if (includeResident) {
        // The selected cut can include hysteresis predecessors outside the target demand.
        atomicOr(&masks[p.requestWord + page], 2u);
      }
      hasFine = hasFine || page != 0u;
      storeArgument(p, entry, c);
      storeArgument(p, entry + 1u, loadData(p, cluster + 8u));
      storeArgument(p, entry + 2u, loadData(p, cluster + 9u));
    }
  }
  if (trackFine && hasFine) {
    atomicOr(&fineSelected, 1u);
  }
  workgroupBarrier();
  return p;
}

@compute @workgroup_size(64)
fn selectClusterList(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) work: vec3u) {
  let p = writeClusterList(lane, work, false, false);
  if (lane == 0u) {
    storeArgument(p, 0u, atomicLoad(&listLength));
  }
}

@compute @workgroup_size(64)
fn selectClusterListWithResidency(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) work: vec3u) {
  let p = writeClusterList(lane, work, true, false);
  if (lane == 0u) {
    storeArgument(p, 0u, atomicLoad(&listLength));
  }
}

@compute @workgroup_size(64)
fn selectClusterListReplacingRoot(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) work: vec3u) {
  let p = writeClusterList(lane, work, true, true);
  if (lane == 0u) {
    let root = rootCoverage[ready[1u + work.x]];
    let detailed = atomicLoad(&fineSelected) != 0u;
    rootLists[root.x] = select(root.y, 0u, detailed);
    storeArgument(p, 0u, select(0u, atomicLoad(&listLength), detailed));
  }
}
