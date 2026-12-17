// Shared atomic bitfield writer for Nanite chunk page transcoding & cross/intra-bank reference resolution.
// Consumers declare `var<storage, read_write> dstBank: array<atomic<u32>>;` at module scope.
fn writeBitsAtomic(baseWord: u32, bitOffset: u32, bitWidth: u32, rawValue: u32) {
  if (bitWidth == 0u) {
    return;
  }
  let mask = (1u << bitWidth) - 1u;
  let value = rawValue & mask;
  let wordIdx = baseWord + (bitOffset >> 5u);
  let shift = bitOffset & 31u;
  atomicOr(&dstBank[wordIdx], value << shift);
  if (shift + bitWidth > 32u) {
    atomicOr(&dstBank[wordIdx + 1u], value >> (32u - shift));
  }
}

fn writeQAtomic(baseWord: u32, localV: u32, posBitsPacked: u32, q: vec3u) {
  let bx = posBitsPacked & 0x1fu;
  let by = (posBitsPacked >> 5u) & 0x1fu;
  let bz = (posBitsPacked >> 10u) & 0x1fu;
  let sumBits = (posBitsPacked >> 15u) & 0x3fu;
  let bitBase = localV * sumBits;
  writeBitsAtomic(baseWord, bitBase, bx, q.x);
  writeBitsAtomic(baseWord, bitBase + bx, by, q.y);
  writeBitsAtomic(baseWord, bitBase + bx + by, bz, q.z);
}
