// One component keeps the original uniform ABI and zero-relative storage addresses.
@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lane: u32) {
  let requestWord = view.slotsCounts.w * 4u;
  selectNativeLod(lane, Selection(
    view.slotsCounts, view.pageLevels.xyz, requestWord,
    view.quality.xyz, requestWord + view.pageLevels.x, vec4u(0u)
  ));
}
