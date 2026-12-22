// Compacts fragment-requested JPEG MCU block keys into the compute decode queue
// and writes the indirect compute dispatch arguments (x = queueCount, y = 1, z = 1).

struct JpegCompactParams {
  totalKeys: u32,
  totalSlots: u32,
  maxQueueLen: u32,
  mipCount: u32,
  mipInfoWordOffset: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

const JPEG_MIP_INFO_STRIDE: u32 = 20u;

@group(0) @binding(0) var<storage, read> srcArena: array<u32>;
@group(0) @binding(1) var<storage, read_write> stateBuf: array<u32>;
@group(0) @binding(2) var<storage, read_write> atomicBuf: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> indirectArgs: array<u32>;
@group(0) @binding(4) var<uniform> compactCfg: JpegCompactParams;

@compute @workgroup_size(1, 1, 1)
fn resetQueue() {
  atomicStore(&atomicBuf[0], 0u);
  indirectArgs[0] = 0u;
  indirectArgs[1] = 1u;
  indirectArgs[2] = 1u;
}

@compute @workgroup_size(64, 1, 1)
fn compactRequests(@builtin(global_invocation_id) gid: vec3u) {
  let flagWords = (compactCfg.totalKeys + 31u) >> 5u;
  let wordIdx = gid.x;
  if (wordIdx >= flagWords) {
    return;
  }
  let reqWord = atomicExchange(&atomicBuf[4u + wordIdx], 0u);
  if (reqWord == 0u) {
    return;
  }
  let decWord = atomicLoad(&atomicBuf[4u + flagWords + wordIdx]);
  var pending = reqWord & (~decWord);
  while (pending != 0u) {
    let bit = countTrailingZeros(pending);
    pending = pending & (pending - 1u);
    let key = (wordIdx << 5u) + bit;
    if (key >= compactCfg.totalKeys) {
      continue;
    }
    // Locate owning mipInfoIndex via mip table scan (small: <= 64 mips total).
    var foundMip = 0xffffffffu;
    for (var m = 0u; m < compactCfg.mipCount; m = m + 1u) {
      let base = compactCfg.mipInfoWordOffset + m * JPEG_MIP_INFO_STRIDE;
      let kBase = srcArena[base + 9u];
      let kCount = max(srcArena[base + 2u], 1u) * max(srcArena[base + 3u], 1u);
      if (key >= kBase && key < kBase + kCount) {
        foundMip = m;
        break;
      }
    }
    if (foundMip == 0xffffffffu) {
      continue;
    }
    let qIdx = atomicAdd(&atomicBuf[0], 1u);
    if (qIdx < compactCfg.maxQueueLen) {
      let dst = compactCfg.totalKeys + compactCfg.totalSlots + qIdx * 2u;
      stateBuf[dst] = key;
      stateBuf[dst + 1u] = foundMip;
    }
  }
}

@compute @workgroup_size(1, 1, 1)
fn finalizeIndirect() {
  let rawCount = atomicLoad(&atomicBuf[0]);
  let clamped = min(rawCount, compactCfg.maxQueueLen);
  atomicStore(&atomicBuf[0], clamped);
  indirectArgs[0] = clamped;
  indirectArgs[1] = 1u;
  indirectArgs[2] = 1u;
}
