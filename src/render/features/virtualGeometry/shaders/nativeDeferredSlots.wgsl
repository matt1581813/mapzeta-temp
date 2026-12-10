// The main pass writes the rejected raw slots at each bin's base. Only recovery reads them.
fn deferredSlot(base: u32, index: u32) -> u32 {
  let capacity = arrayLength(&history) / 3u;
  return history[2u * capacity + base + index];
}
fn deferSlot(base: u32, rank: u32, slot: u32) {
  let capacity = arrayLength(&history) / 3u;
  history[2u * capacity + base + rank] = slot;
}
