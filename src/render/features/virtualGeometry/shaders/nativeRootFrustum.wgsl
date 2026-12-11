// Coverage owns the authored count. This pass writes only this camera's compact draw list.
struct Placement { color: vec4f, high: vec4f, low: vec4f, projection: vec4u }
struct View { matrix: mat4x4f, high: vec4f, low: vec4f }
struct Cut { epoch: vec4u, viewport: vec2u, clipJitter: vec2f }
@group(0) @binding(0) var<storage, read> roots: array<u32>;
@group(0) @binding(1) var<storage, read_write> visible: array<u32>;
@group(0) @binding(2) var<storage, read> mapping: array<u32>;
@group(0) @binding(3) var<storage, read> boxes: array<vec4f>;
@group(0) @binding(4) var<storage, read> placements: array<Placement>;
@group(0) @binding(5) var<storage, read> projections: array<mat4x4f>;
@group(0) @binding(6) var<uniform> view: View;
@group(0) @binding(7) var<uniform> cut: Cut;

var<workgroup> planes: array<vec4f, 6>;
var<workgroup> parentClass: u32;
var<workgroup> drawn: atomic<u32>;

// 0 outside, 1 intersecting, 2 inside. A box without published bounds stays visible.
fn classifyBox(box: u32) -> u32 {
  let lo = boxes[box];
  if (lo.w == 0.0) { return 2u; }
  let hi = boxes[box + 1u].xyz;
  var fullyInside = true;
  for (var i = 0u; i < 6u; i++) {
    let p = planes[i];
    let positive = p.xyz >= vec3f(0);
    if (dot(p.xyz, select(lo.xyz, hi, positive)) + p.w < 0.0) { return 0u; }
    fullyInside = fullyInside && dot(p.xyz, select(hi, lo.xyz, positive)) + p.w >= 0.0;
  }
  return select(1u, 2u, fullyInside);
}

@compute @workgroup_size(64)
fn filterRoots(@builtin(workgroup_id) work: vec3u, @builtin(num_workgroups) groups: vec3u,
               @builtin(local_invocation_index) lane: u32) {
  let component = work.y * groups.x + work.x;
  if (component >= cut.epoch.w) { return; }
  let record = arrayLength(&mapping) - 4u * cut.epoch.w + 4u * component;
  let first = mapping[record];
  let list = mapping[record + 1u];
  let count = roots[list];
  // All lanes follow the same placement. Uniform loads keep barriers uniform in WGSL.
  if (lane == 0u) {
    parentClass = select(1u, 0u, count == 0u);
    let placement = placements[mapping[record + 2u]];
    let origin = translateHighLowRelativeToEye(placement.high.xyz, placement.low.xyz, view.high.xyz, view.low.xyz);
    var local = projections[placement.projection.x];
    local[3] = view.matrix * vec4f(origin, 1);
    var m = transpose(local);
    // Center the guarded frustum on the physical camera for every TAA sample.
    m[0] -= cut.clipJitter.x * m[3];
    m[1] -= cut.clipJitter.y * m[3];
    let guard = vec2f(1) + vec2f(2) / vec2f(cut.viewport);
    planes[0] = m[3] * guard.x + m[0];
    planes[1] = m[3] * guard.x - m[0];
    planes[2] = m[3] * guard.y + m[1];
    planes[3] = m[3] * guard.y - m[1];
    planes[4] = m[2];
    planes[5] = m[3] - m[2];
    if (count > 0u) {
      let parent = u32(boxes[2u * first + 1u].w);
      if (parent != 0u) { parentClass = classifyBox(2u * (parent - 1u)); }
    }
  }
  let state = workgroupUniformLoad(&parentClass);
  if (state == 0u) {
    if (lane == 0u) { visible[list] = 0u; }
    return;
  }
  for (var i = lane; i < count; i += 64u) {
    let src = list + 1u + 3u * i;
    let ordinal = roots[src];
    var index = i;
    if (state == 1u) {
      if (classifyBox(2u * (first + ordinal)) == 0u) { continue; }
      index = atomicAdd(&drawn, 1u);
    }
    let dst = list + 1u + 3u * index;
    visible[dst] = ordinal;
    visible[dst + 1u] = roots[src + 1u];
    visible[dst + 2u] = roots[src + 2u];
  }
  workgroupBarrier();
  if (lane == 0u) { visible[list] = select(atomicLoad(&drawn), count, state == 2u); }
}

