@group(0) @binding(0) var<storage, read_write> bounds: array<vec4u>;
@group(0) @binding(1) var<storage, read> selectedEpochs: array<u32>;
@group(0) @binding(2) var<uniform> cut: vec4u;

// Derive the active parents once when the accepted LOD list is scattered. The
// per-frame visibility traversal can then reject a parent before touching its leaves.
@compute @workgroup_size(64)
fn markSelectedParents(@builtin(global_invocation_id) work: vec3u) {
  let page = work.x;
  if (page >= cut.w) { return; }
  let address = cut.z + 2u * (cut.w + 1u) + page;
  let range = bounds[address];
  var hasMembers = 0u;
  for (var c = range.x; c < range.x + range.y; c++) {
    if (selectedEpochs[c] == cut.y) { hasMembers = 1u; break; }
  }
  bounds[address].z = hasMembers;
}
