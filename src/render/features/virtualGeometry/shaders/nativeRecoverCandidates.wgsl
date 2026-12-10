struct RecoveryQueue { nextParent: u32, nextLeaf: u32, parents: u32, leaves: u32, items: array<u32> }
@group(0) @binding(7) var<storage, read> queue: RecoveryQueue;
var<workgroup> reopened: u32;

fn recoverLeaf(c: u32, placement: u32) {
  let leaf = 2u * c;
  let hidden = boxHidden(bitcast<vec3f>(bounds[leaf].xyz), bitcast<vec3f>(bounds[leaf + 1u].xyz), placements[placement]);
  bounds[leaf].w = bitcast<u32>(select(1.0, -1.0, hidden));
}

@compute @workgroup_size(64)
fn recoverCandidates(@builtin(workgroup_id) group: vec3u, @builtin(num_workgroups) groups: vec3u,
                     @builtin(local_invocation_index) lane: u32) {
  let job = group.x + group.y * groups.x;
  if (job < queue.parents && lane == 0u) {
    let page = queue.items[job];
    let parent = cut.parentBase + 2u * page;
    let hi = bitcast<vec4f>(bounds[parent + 1u]);
    let hidden = boxHidden(bitcast<vec3f>(bounds[parent].xyz), hi.xyz, placements[u32(hi.w)]);
    bounds[parent].w = bitcast<u32>(select(1.0, -1.0, hidden));
    reopened = u32(!hidden);
  }
  let expand = workgroupUniformLoad(&reopened);
  if (job < queue.parents) {
    if (expand == 0u) { return; }
    let page = queue.items[job];
    let placement = u32(bitcast<f32>(bounds[cut.parentBase + 2u * page + 1u].w));
    let range = bounds[cut.parentBase + 2u * (cut.pageCount + 1u) + page];
    for (var c = range.x + lane; c < range.x + range.y; c += 64u) {
      if (selectedEpochs[c] == cut.current) { recoverLeaf(c, placement); }
    }
  } else {
    let index = (job - queue.parents) * 64u + lane;
    if (index >= queue.leaves) { return; }
    let c = queue.items[cut.pageCount + index];
    let parent = 2u * (u32(bitcast<f32>(bounds[2u * c + 1u].w)) - 1u);
    recoverLeaf(c, u32(bitcast<f32>(bounds[parent + 1u].w)));
  }
}
