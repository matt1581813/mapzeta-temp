struct RecoveryQueue {
  nextParent: atomic<u32>, nextLeaf: atomic<u32>, parents: u32, leaves: u32, items: array<u32>,
}
@group(0) @binding(0) var<storage, read_write> queue: RecoveryQueue;
@group(0) @binding(1) var<storage, read_write> indirect: array<u32>;

// Publish immutable counts for post and start the next build with empty append counters.
@compute @workgroup_size(1)
fn finishQueue() {
  let parents = atomicExchange(&queue.nextParent, 0u);
  let leaves = atomicExchange(&queue.nextLeaf, 0u);
  queue.parents = parents;
  queue.leaves = leaves;
  let groups = parents + (leaves + 63u) / 64u;
  indirect[0] = min(groups, 65535u);
  indirect[1] = (groups + 65534u) / 65535u;
  indirect[2] = 1u;
}
