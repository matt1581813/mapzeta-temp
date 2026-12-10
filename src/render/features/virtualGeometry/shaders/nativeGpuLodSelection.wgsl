// Shared selection ABI. CPU Float64 preprocessing is shared with NativeLodState; all metric units are metres.
struct View {
  cameraHigh: vec4f,
  cameraLow: vec4f,
  forwardNear: vec4f,
  quality: vec4f, // projected scale, hysteresis, orthographic flag, accepted-history flag
  slotsCounts: vec4u, // previous mask slot, proposed mask slot, nodes, clusters
  pageLevels: vec4u, // pages, topological levels, roots, reserved
  planes: array<vec4f, 6>, // normals and Float64-rebased camera-relative distance
}
struct Selection {
  slotsCounts: vec4u,
  pageLevels: vec3u,
  requestWord: u32, // absolute page-request offset in masks
  quality: vec3f,
  historyWord: u32, // absolute offset of the two history flags
  offsets: vec4u,
}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<storage, read> data: array<u32>;
@group(0) @binding(2) var<storage, read> ready: array<u32>;
// Two accepted/proposed masks, candidate and hysteresis-band mask per component.
// History flags and missing-page words use the explicit addresses in Selection.
@group(0) @binding(3) var<storage, read_write> masks: array<atomic<u32>>;
// The entry point defines the output layout. The accepted/proposed masks are shared.
@group(0) @binding(4) var<storage, read_write> arguments: array<u32>;
var<workgroup> reached: array<atomic<u32>, 512>;
var<workgroup> different: atomic<u32>;
var<workgroup> uniformDifference: u32;


fn loadData(p: Selection, word: u32) -> u32 { return data[p.offsets.x + word]; }
fn loadReady(p: Selection, word: u32) -> u32 { return ready[p.offsets.y + word]; }
fn loadMask(p: Selection, word: u32) -> u32 { return atomicLoad(&masks[p.offsets.z + word]); }
fn storeMask(p: Selection, word: u32, value: u32) { atomicStore(&masks[p.offsets.z + word], value); }
fn storeArgument(p: Selection, word: u32, value: u32) { arguments[p.offsets.w + word] = value; }

fn metric(p: Selection, word: u32) -> f32 { return bitcast<f32>(loadData(p, word)); }
fn sphere(p: Selection, base: u32) -> vec4f {
  let high = vec3f(metric(p, base), metric(p, base + 1u), metric(p, base + 2u));
  let low = vec3f(metric(p, base + 4u), metric(p, base + 5u), metric(p, base + 6u));
  return vec4f((high - view.cameraHigh.xyz) + (low - view.cameraLow.xyz), metric(p, base + 3u));
}
fn visible(s: vec4f) -> bool {
  for (var plane = 0u; plane < 6u; plane++) {
    let p = view.planes[plane];
    if (dot(p.xyz, s.xyz) + p.w < -s.w) { return false; }
  }
  return true;
}
// UE GetProjectedEdgeScales, retaining the accepted CPU selector's clipping and leaf semantics.
fn edgeScales(p: Selection, s: vec4f) -> vec2f {
  if (p.quality.z != 0.0) { return vec2f(1.0); }
  let near = view.forwardNear.w;
  let forward = dot(s.xyz, view.forwardNear.xyz);
  let radius = s.w;
  if (forward + radius <= near) { return vec2f(0.0); }
  let distanceSquared = dot(s.xyz, s.xyz);
  let sideSquared = distanceSquared - forward * forward;
  let side = sqrt(max(0.0, sideSquared));
  let tangentSquared = distanceSquared - radius * radius;
  let tangent = sqrt(max(0.0, tangentSquared));
  let h = near - forward;
  var bottom = (radius * side + tangent * forward) / distanceSquared;
  var top = (-radius * side + tangent * forward) / distanceSquared;
  if (tangentSquared < 0.0 || bottom * tangent < near) {
    let bx = max(side - sqrt(radius * radius - h * h), 0.0);
    bottom = near / sqrt(bx * bx + near * near);
  }
  if (tangentSquared < 0.0 || top * tangent < near) {
    let tx = side + sqrt(radius * radius - h * h);
    top = near / sqrt(tx * tx + near * near);
  }
  let maxH = max(h, 0.0);
  return vec2f(max(forward - radius, near) * top,
    max(forward + radius, near) * select(bottom, 1.0, radius * radius - sideSquared >= maxH * maxH));
}

fn scan(p: Selection, maskOffset: u32, scale: f32, collectNeeds: bool, includeResident: bool, lane: u32) {
  for (var c = lane; c < p.slotsCounts.w; c += 64u) { storeMask(p, maskOffset + c, 0u); }
  for (var node = lane; node < p.slotsCounts.z; node += 64u) { atomicStore(&reached[node], 0u); }
  workgroupBarrier();
  storageBarrier();
  for (var root = lane; root < p.pageLevels.z; root += 64u) {
    atomicStore(&reached[loadData(p, loadData(p, 9) + root)], 1u);
  }
  workgroupBarrier();
  for (var level = 0u; level < p.pageLevels.y; level++) {
    let first = loadData(p, loadData(p, 7) + level);
    let end = loadData(p, loadData(p, 7) + level + 1u);
    for (var index = first + lane; index < end; index += 64u) {
      let node = loadData(p, loadData(p, 8) + index);
      if (atomicLoad(&reached[node]) == 0u) { continue; }
      for (var child = 0u; child < 4u; child++) {
        let base = loadData(p, 5) + (node * 4u + child) * 16u;
        let kind = loadData(p, base + 9u);
        if (kind == 0u) { continue; }
        let s = sphere(p, base);
        if (!visible(s)) { continue; }
        let edge = edgeScales(p, s);
        if (edge.x > scale * metric(p, base + 8u)) { continue; }
        if (kind == 1u) {
          atomicStore(&reached[loadData(p, base + 10u)], 1u);
          continue;
        }
        let counter = bitcast<i32>(loadReady(p, loadData(p, 12) + loadData(p, base + 13u)));
        let minimum = metric(p, base + 7u) * select(1.0, -1.0, counter > 0);
        if (edge.y < scale * minimum) { continue; }
        let group = loadData(p, base + 12u);
        let groupReady = loadReady(p, loadData(p, 11) + group) != 0u;
        if (collectNeeds && (includeResident || !groupReady)) {
          for (var page = 0u; page < p.pageLevels.x; page++) {
            let bits = loadData(p, loadData(p, 10) + group * 2u + page / 32u);
            if ((bits & (1u << (page & 31u))) != 0u && (includeResident || loadReady(p, page) == 0u)) {
              atomicStore(&masks[p.requestWord + page], 1u);
            }
          }
        }
        if (!groupReady) {
          continue;
        }
        let firstCluster = loadData(p, base + 10u);
        let limit = firstCluster + loadData(p, base + 11u);
        for (var c = firstCluster; c < limit; c++) {
          let cluster = loadData(p, 6) + c * 12u;
          let cs = sphere(p, cluster);
          if (!visible(cs)) { continue; }
          if (loadReady(p, loadData(p, 13) + c) != 0u || edgeScales(p, cs).x > scale * metric(p, cluster + 7u)) {
            storeMask(p, maskOffset + c, 1u);
          }
        }
      }
    }
    // Longest-path layers ensure a shared descendant is processed after every possible parent.
    workgroupBarrier();
  }
  storageBarrier();
}

fn differs(p: Selection, maskOffset: u32, previous: u32, lane: u32) -> u32 {
  if (lane == 0u) { atomicStore(&different, 0u); }
  workgroupBarrier();
  for (var c = lane; c < p.slotsCounts.w; c += 64u) {
    if (loadMask(p, maskOffset + c) != loadMask(p, previous + c)) {
      atomicStore(&different, 1u);
    }
  }
  workgroupBarrier();
  if (lane == 0u) { uniformDifference = atomicLoad(&different); }
  return workgroupUniformLoad(&uniformDifference);
}

fn hadCut(p: Selection, slot: u32, lane: u32) -> u32 {
  if (lane == 0u) {
    uniformDifference = atomicLoad(&masks[p.historyWord + slot]);
  }
  return workgroupUniformLoad(&uniformDifference);
}

fn chooseNativeLod(lane: u32, p: Selection, includeResident: bool) -> u32 {
  let count = p.slotsCounts.w;
  for (var page = lane; page < p.pageLevels.x; page += 64u) {
    atomicStore(&masks[p.requestWord + page], 0u);
  }
  storageBarrier();
  let candidate = 2u * count;
  let band = 3u * count;
  let previous = p.slotsCounts.x * count;
  scan(p, candidate, p.quality.x, true, includeResident, lane);
  var source = candidate;
  let changed = differs(p, candidate, previous, lane);
  let history = hadCut(p, p.slotsCounts.x, lane);
  if (changed != 0u && p.quality.y != 0.0 && history != 0u) {
    scan(p, band, p.quality.x / (1.0 + p.quality.y), false, false, lane);
    if (differs(p, band, previous, lane) == 0u) {
      source = previous;
    } else {
      scan(p, band, p.quality.x / (1.0 - p.quality.y), false, false, lane);
      if (differs(p, band, previous, lane) == 0u) { source = previous; }
    }
  }
  if (lane == 0u) {
    atomicStore(&masks[p.historyWord + p.slotsCounts.y], select(history, 1u, changed != 0u));
  }
  return source;
}

// Stable drawIndexedIndirect records: indexCount, instanceCount, firstIndex, baseVertex, firstInstance.
fn selectNativeLod(lane: u32, p: Selection) {
  let count = p.slotsCounts.w;
  let destination = p.slotsCounts.y * count;
  let source = chooseNativeLod(lane, p, false);
  for (var c = lane; c < count; c += 64u) {
    let selected = loadMask(p, source + c);
    storeMask(p, destination + c, selected);
    let cluster = loadData(p, 6) + c * 12u;
    storeArgument(p, c * 5u, loadData(p, cluster + 9u));
    storeArgument(p, c * 5u + 1u, selected);
    storeArgument(p, c * 5u + 2u, loadData(p, cluster + 8u));
    storeArgument(p, c * 5u + 3u, 0u);
    storeArgument(p, c * 5u + 4u, 0u);
  }
}
