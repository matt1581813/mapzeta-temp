var<workgroup> flags: array<u32,64>;
var<workgroup> kept: u32;
var<workgroup> passCount: u32;

@compute @workgroup_size(64)
fn compactClusters(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let bin = firstBin + group.x;
  let binCount = arrayLength(&args) / 2u;
  let word = 1u + 3u * bin;
  let base = bins[word + 1u];
  var mainCount = 0u;
  if (recovery) { mainCount = args[bin].y; }
  if (lane == 0u) {
    kept = 0u;
    passCount = bins[word] - mainCount;
  }
  let count = workgroupUniformLoad(&passCount);
  for (var start = 0u; start < count; start += 64u) {
    let i = start + lane;
    var slot = base + i;
    var record = vec2u(0);
    var keep = false;
    if (i < count) {
      if (recovery) { slot = deferredSlot(base, i); }
      record = refs[slot];
      keep = !clusterHidden(slot, record);
    }
    flags[lane] = u32(keep);
    workgroupBarrier();
    for (var step = 1u; step < 64u; step *= 2u) {
      let sum = flags[lane] + select(0u, flags[(lane - step) & 63u], lane >= step);
      workgroupBarrier();
      flags[lane] = sum;
      workgroupBarrier();
    }
    let prefix = kept + flags[lane];
    if (keep) {
      visible[base + mainCount + prefix - 1u] = record;
    } else if (!recovery && i < count) {
      deferSlot(base, i - prefix, slot);
    }
    workgroupBarrier();
    if (lane == 0u) { kept += flags[63]; }
    workgroupBarrier();
  }
  if (lane == 0u) {
    let index = select(bin, binCount + bin, recovery);
    let firstVertex = (bin * 512u) | select(0u, 0x80000000u, recovery);
    args[index] = vec4u((8u << (bin % 5u)) * 3u, kept, firstVertex, 0u);
    if (!recovery) { visible[arrayLength(&visible) - binCount + bin] = vec2u(kept, 0); }
  }
}
