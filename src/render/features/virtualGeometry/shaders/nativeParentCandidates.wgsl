struct RecoveryQueue {
  nextParent: atomic<u32>, nextLeaf: atomic<u32>, parents: u32, leaves: u32, items: array<u32>,
}
@group(0) @binding(7) var<storage, read_write> queue: RecoveryQueue;
var<workgroup> visitChildren: u32;

// The LOD cut stays authoritative for residency. Only visibility candidates descend
// here, so a historical rejection can be revisited against this frame's main depth.
@compute @workgroup_size(64)
fn visitParent(@builtin(workgroup_id) group: vec3u, @builtin(num_workgroups) groups: vec3u,
               @builtin(local_invocation_index) lane: u32) {
  let page = group.x + group.y * groups.x;
  if (page >= cut.pageCount) { return; }
  let parent = cut.parentBase + 2u * page;
  let range = bounds[cut.parentBase + 2u * (cut.pageCount + 1u) + page];
  let end = range.x + range.y;
  let hi = bitcast<vec4f>(bounds[parent + 1u]);
  if (lane == 0u && range.z != 0u) {
    let lo = bitcast<vec4f>(bounds[parent]);
    let hidden = boxHidden(lo.xyz, hi.xyz, placements[u32(hi.w)]);
    bounds[parent].w = bitcast<u32>(select(1.0, -1.0, hidden));
    if (hidden) {
      queue.items[atomicAdd(&queue.nextParent, 1u)] = page;
    }
    visitChildren = u32(!hidden);
  }
  let visit = workgroupUniformLoad(&visitChildren);
  if (visit == 0u) { return; }
  for (var c = range.x + lane; c < end; c += 64u) {
    if (selectedEpochs[c] != cut.current) { continue; }
    let leaf = 2u * c;
    let low = bitcast<vec4f>(bounds[leaf]);
    let hidden = boxHidden(low.xyz, bitcast<vec3f>(bounds[leaf + 1u].xyz), placements[u32(hi.w)]);
    if (hidden) {
      queue.items[cut.pageCount + atomicAdd(&queue.nextLeaf, 1u)] = c;
    }
    bounds[leaf].w = bitcast<u32>(select(1.0, -1.0, hidden));
  }
}
