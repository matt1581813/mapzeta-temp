// Four placements share one 64-thread workgroup. Each placement's selected cluster list
// is striped over 16 lanes, preserving the triangle totals used by streaming feedback.
struct ListParameters { clusterWords: u32, components: u32, binCount: u32, globalClusterBase: u32, bankStride: u32 }
struct CutEpoch { previous: u32, current: u32, padding: vec2u }
@group(0) @binding(0) var<uniform> parameters: ListParameters;
@group(0) @binding(1) var<storage, read> selections: array<u32>;
@group(0) @binding(2) var<storage, read> mapping: array<u32>;
@group(0) @binding(3) var<storage, read> cullModes: array<u32>;
// One tail word, followed by [count, base, cursor] for every BANK/winding/size bin.
@group(0) @binding(4) var<storage, read_write> binWords: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> indirect: array<vec4u>;
@group(0) @binding(6) var<storage, read_write> references: array<vec2u>;
@group(0) @binding(7) var<storage, read_write> feedback: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read_write> lastSelected: array<u32>;
@group(0) @binding(9) var<uniform> epoch: CutEpoch;

// Modes 1/2/3 are CCW, CW and two-sided. Capacity bands are 8/16/32/64/128 triangles.
fn clusterBin(bank: u32, mode: u32, triangles: u32) -> u32 {
  let band = 29u - countLeadingZeros(max(triangles - 1u, 4u));
  return bank * parameters.bankStride + (mode - 1u) * 5u + band;
}

fn placementRecord(component: u32) -> vec4u {
  let word = parameters.clusterWords + component * 4u;
  return vec4u(mapping[word], mapping[word + 1u], mapping[word + 2u], mapping[word + 3u]);
}

const lanesPerPlacement = 16u;
var<workgroup> clusterSums: array<vec2u, 64>;

@compute @workgroup_size(64)
fn countClusters(@builtin(global_invocation_id) work: vec3u, @builtin(local_invocation_index) local: u32) {
  let component = work.x / lanesPerPlacement;
  let lane = local % lanesPerPlacement;
  var sums = vec2u(0u);
  if (component < parameters.components) {
    let placement = placementRecord(component);
    let mode = cullModes[placement.z];
    let count = selections[placement.y];
    for (var chosen = lane; chosen < count; chosen += lanesPerPlacement) {
      let entry = placement.y + 1u + chosen * 3u;
      let indexCount = selections[entry + 2u];
      let ordinal = selections[entry];
      sums += vec2u(indexCount, u32(ordinal >= placement.w));
      let bank = mapping[placement.x + ordinal];
      let bin = clusterBin(bank, mode, indexCount / 3u);
      atomicAdd(&binWords[1u + bin * 3u], 1u);
    }
  }
  clusterSums[local] = sums;
  workgroupBarrier();
  if (lane == 0u && component < parameters.components) {
    for (var next = 1u; next < lanesPerPlacement; next++) {
      sums += clusterSums[local + next];
    }
    let outWord = placementRecord(component).z * 5u;
    atomicStore(&feedback[outWord], sums.x);
    atomicStore(&feedback[outWord + 1u], sums.y);
  }
}

@compute @workgroup_size(64)
fn allocateBins(@builtin(global_invocation_id) work: vec3u) {
  let bin = work.x;
  if (bin >= parameters.binCount) { return; }
  let word = 1u + bin * 3u;
  let count = atomicLoad(&binWords[word]);
  if (count != 0u) {
    let first = atomicAdd(&binWords[0], count);
    atomicStore(&binWords[word + 1u], first);
  }
  // Encode the bin in firstVertex; no optional indirect-first-instance support is needed.
  indirect[bin] = vec4u((8u << (bin % 5u)) * 3u, count, bin * 512u, 0u);
}

@compute @workgroup_size(64)
fn scatterClusters(@builtin(global_invocation_id) work: vec3u) {
  let component = work.x / lanesPerPlacement;
  if (component >= parameters.components) { return; }
  let placement = placementRecord(component);
  let mode = cullModes[placement.z];
  let count = selections[placement.y];
  for (var chosen = work.x % lanesPerPlacement; chosen < count; chosen += lanesPerPlacement) {
    let entry = placement.y + 1u + chosen * 3u;
    let localCluster = placement.x + selections[entry];
    let bank = mapping[localCluster];
    let triangles = selections[entry + 2u] / 3u;
    let bin = clusterBin(bank, mode, triangles);
    let binWord = 1u + bin * 3u;
    let destination = atomicLoad(&binWords[binWord + 1u]) + atomicAdd(&binWords[binWord + 2u], 1u);
    // The ordinal identifies the same immutable vertices across BANK changes.
    let cluster = parameters.globalClusterBase + localCluster;
    let retained = epoch.previous != 0u && lastSelected[cluster] == epoch.previous;
    lastSelected[cluster] = epoch.current;
    /*PUBLISH_OCCLUSION_ORDINAL*/
    // Bit 31 rejects history on the first frame of a newly selected cluster.
    let changed = select(0x80000000u, 0u, retained);
    references[destination] = vec2u(selections[entry + 1u], changed | (placement.z << 8u) | triangles);
  }
}
