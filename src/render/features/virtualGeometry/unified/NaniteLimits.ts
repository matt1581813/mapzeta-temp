export const NANITE_CHUNK_BYTES = 16 * 1024;
export const NANITE_CHUNK_WORDS = NANITE_CHUNK_BYTES / 4;
export const NANITE_CLUSTER_HEADER_WORDS = 8;
export const NANITE_CLUSTER_RECORD_WORDS = 12;
export const NANITE_INSTANCE_RECORD_WORDS = 16;

export const NANITE_DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
/** Root and detail rasters coexist with Meshopt staging in the same Scene manager. Keep the byte cap. */
export const nativeModelBufferManagerOptions = { budgetBytes: 1536 * 1024 * 1024, maximumBackings: 512 };
export const NANITE_SMALL_BANK_BYTES = 32 * 1024 * 1024;
export const NANITE_LARGE_BANK_BYTES = 128 * 1024 * 1024;
export const NANITE_DEFAULT_IDLE_RECLAIM_MS = 10_000;
export const NANITE_INITIAL_CLUSTER_CAPACITY = 32_768;

export const NANITE_MAX_POSITION_BITS = 21;
export const NANITE_MAX_NORMAL_BITS = 16;
export const NANITE_MAX_UV_SETS = 4;
export const NANITE_P21_MASK = 0x1fffff;
export const NANITE_CLUSTER_FLAG_F32_POS = 1;
export const NANITE_CLUSTER_FLAG_HAS_UV0 = 2;
export const NANITE_CLUSTER_FLAG_RAW_TRIS = 4;
export const NANITE_CLUSTER_UV_COUNT_SHIFT = 25;
export const NANITE_CLUSTER_UV_COUNT_MASK = 7;

export const NANITE_TRIANGLE_BANDS = [32, 64, 128] as const;
export const NANITE_BANDS_PER_MODE = NANITE_TRIANGLE_BANDS.length;
export const NANITE_MODES_PER_BANK = 3;
export const NANITE_BINS_PER_BANK = NANITE_MODES_PER_BANK * NANITE_BANDS_PER_MODE;
export const NANITE_INDIRECT_RECORD_BYTES = 16;

export const NANITE_RESOURCE_RECORD_WORDS = 24;
export const NANITE_NODE_CHILD_WORDS = 16;
export const NANITE_CLUSTER_LOD_WORDS = 8;
export const NANITE_INSTANCE_CULL_WORDS = 24;
export const NANITE_VISIBLE_INSTANCE_WORDS = 52;
export const NANITE_NODE_QUEUE_HEADER_WORDS = 16;
export const NANITE_NODE_CULL_GROUP_SIZE = 64;
export const NANITE_NODE_CULL_FANOUT = 4;
export const NANITE_NODE_CULL_FANOUT_BITS = 2;
export const NANITE_NODE_CULL_MAX_LEVELS_PER_DISPATCH = 3;
export const NANITE_NODE_CULL_DEFAULT_GROUP_BUDGET = 512;
export const NANITE_MAX_TRAVERSAL_DISPATCHES = 24;
export const NANITE_NODE_QUEUE_HEADER_SLOTS = NANITE_MAX_TRAVERSAL_DISPATCHES + 1;
export const NANITE_NODE_QUEUE_PAYLOAD_WORDS =
  NANITE_NODE_QUEUE_HEADER_SLOTS * NANITE_NODE_QUEUE_HEADER_WORDS;
export const NANITE_DEFAULT_NODE_QUEUE_CAPACITY = 131_072;
export const NANITE_DEFAULT_CANDIDATE_CLUSTER_CAPACITY = 131_072;
export const NANITE_DEFAULT_OCCLUDED_INSTANCE_CAPACITY = 16_384;
export const NANITE_CHILD_FLAG_STOP_DESCENT = 1 << 16;
export const NANITE_STATE_HEADER_WORDS = 4;
export const NANITE_PRIORITY_HASH_SLOTS = 4096;
export const NANITE_PRIORITY_HASH_WORDS = NANITE_PRIORITY_HASH_SLOTS * 2;
export const NANITE_REQUEST_WANTED_BIT = 1;
export const NANITE_REQUEST_USED_BIT = 2;
export const NANITE_DEFAULT_VISIBLE_CLUSTER_CAPACITY = 65_536;
// Opaque phases 0+1 share [0, 2 * visibleCap) in binnedRefs and encode refIdx in 21 VisBuffer bits (max 0x1fffff).
export const NANITE_MAX_VISIBLE_CAPACITY_PER_PHASE = 0x100000;
export const NANITE_DEFAULT_FEEDBACK_INTERVAL_MS = 1000 / 60;

export const NANITE_PHASE_COUNT = 3;
export const NANITE_HZB_STATE_HEADER_WORDS = 16;
export const NANITE_HZB_MAX_DISPATCHES = 4;
// 0: mainClusterCull, 1: mainScatter, 2: occInstCull, 3: postClusterCull, 4: glassClassify,
// 5: postScatter, 6..9: hzbRefresh[0..3], 10: glassScatter, 11: occNodeSeed, 12..15: reserved.
export const NANITE_DISPATCH_RECORD_COUNT = 16;
export const NANITE_DEFAULT_TILE_RETIRE_DELAY_MS = 3_000;
export const NANITE_RELAXED_TILE_RETIRE_DELAY_MS = 15_000;
export const NANITE_POOL_HIGH_WATERMARK = 0.85;

export interface NaniteNodeCullSplit {
  readonly baseDepth: 1 | 2;
  readonly upgradedGroups: number;
}

/**
 * Compute adaptive workgroup count for 64-lane 1..3-level hierarchy traversal.
 * Ported from UE5.9.0 `NaniteHierarchyTraversalCommon.ush` (`3eff67728f3af055923319b71972e86b39cc77bd`).
 * Copyright Epic Games, Inc. All Rights Reserved.
 */
export function computeNodeCullGroupCount(
  nodeCount: number,
  groupBudget = NANITE_NODE_CULL_DEFAULT_GROUP_BUDGET
): number {
  if (!Number.isInteger(nodeCount) || nodeCount < 0) {
    throw new RangeError('nodeCount must be a non-negative integer.');
  }
  if (!Number.isInteger(groupBudget) || groupBudget < 1) {
    throw new RangeError('groupBudget must be a positive integer.');
  }
  if (nodeCount === 0) {
    return 0;
  }
  const minGroups = (nodeCount + 15) >>> 4;
  return Math.min(nodeCount, Math.max(groupBudget, minGroups));
}

/**
 * Split dispatched 64-lane workgroups across depth 1..3 traversal so upper levels fan out in one dispatch.
 * Ported from UE5.9.0 `NaniteHierarchyTraversalCommon.ush` (`3eff67728f3af055923319b71972e86b39cc77bd`).
 * Copyright Epic Games, Inc. All Rights Reserved.
 */
export function computeNodeCullSplit(
  nodeCount: number,
  groupBudget = NANITE_NODE_CULL_DEFAULT_GROUP_BUDGET
): NaniteNodeCullSplit {
  if (!Number.isInteger(nodeCount) || nodeCount < 0) {
    throw new RangeError('nodeCount must be a non-negative integer.');
  }
  if (!Number.isInteger(groupBudget) || groupBudget < 1) {
    throw new RangeError('groupBudget must be a positive integer.');
  }
  if (nodeCount === 0) {
    return { baseDepth: 2, upgradedGroups: 0 };
  }
  const budget = Math.min(groupBudget, nodeCount);
  const depth2Capacity = budget * 4;
  if (nodeCount <= depth2Capacity) {
    return {
      baseDepth: 2,
      upgradedGroups: Math.floor((depth2Capacity - nodeCount) / 3),
    };
  }
  const capacity = budget * 16;
  return {
    baseDepth: 1,
    upgradedGroups: Math.floor((capacity - Math.min(nodeCount, capacity)) / 12),
  };
}

export interface NaniteHzbDispatchLevel {
  readonly baseMip: number;
  readonly mipCount: 1 | 2 | 3 | 4;
  readonly width: number;
  readonly height: number;
  readonly workgroupsX: number;
  readonly workgroupsY: number;
}

export interface NaniteHzbPyramidPlan {
  readonly mip0Width: number;
  readonly mip0Height: number;
  readonly mipLevelCount: number;
  readonly dispatches: readonly NaniteHzbDispatchLevel[];
}

function prevPow2(n: number): number {
  return 1 << Math.floor(Math.log2(n));
}

/**
 * Plan conservative power-of-two Reverse-Z HZB dimensions from full-screen depth extents.
 * Each dispatch writes up to 4 storage mip levels via shared memory.
 */
export function computeHzbPyramidPlan(
  depthWidth: number,
  depthHeight: number,
  halfResolution = false
): NaniteHzbPyramidPlan {
  if (
    !Number.isSafeInteger(depthWidth) ||
    depthWidth < 1 ||
    !Number.isSafeInteger(depthHeight) ||
    depthHeight < 1
  ) {
    throw new RangeError('Depth dimensions must be positive safe integers.');
  }
  const mip0Width = prevPow2(halfResolution ? Math.max(1, Math.floor(depthWidth / 2)) : depthWidth);
  const mip0Height = prevPow2(halfResolution ? Math.max(1, Math.floor(depthHeight / 2)) : depthHeight);
  const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(mip0Width, mip0Height)));
  const dispatches: NaniteHzbDispatchLevel[] = [];
  for (let baseMip = 0; baseMip < mipLevelCount; baseMip += 4) {
    const mipCount = Math.min(4, mipLevelCount - baseMip) as 1 | 2 | 3 | 4;
    const width = Math.max(1, mip0Width >> baseMip);
    const height = Math.max(1, mip0Height >> baseMip);
    dispatches.push({
      baseMip,
      mipCount,
      width,
      height,
      workgroupsX: Math.ceil(width / 16),
      workgroupsY: Math.ceil(height / 16),
    });
  }
  return { mip0Width, mip0Height, mipLevelCount, dispatches };
}

export interface NaniteBankGeometryOptions {
  readonly maxBytes?: number;
  readonly bankBytes?: number;
  readonly initialBanks?: number;
  readonly idleReclaimMs?: number;
}

export interface NaniteBankGeometry {
  readonly maxBytes: number;
  readonly bankBytes: number;
  readonly chunksPerBank: number;
  readonly maxBanks: number;
  readonly initialBanks: number;
  readonly idleReclaimMs: number;
}

export interface NaniteClusterLayout {
  readonly forceF32: boolean;
  readonly posWords: number;
  readonly normalWordOffset: number;
  readonly normWords: number;
  readonly stripWordOffset: number;
  readonly stripDwords: number;
  readonly indexDataWords: number;
  readonly stripWords: number;
  readonly totalWords: number;
}

function popcount32(v: number): number {
  let x = v >>> 0;
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Return the 0/1/2 triangle-capacity band index matching 32/64/128 triangles. */
export function triangleBandIndex(triangles: number): number {
  if (!Number.isInteger(triangles) || triangles < 0 || triangles > 128) {
    throw new RangeError('Cluster triangle count must be an integer in 0..128.');
  }
  if (triangles <= 32) {
    return 0;
  }
  return triangles <= 64 ? 1 : 2;
}

/** Maximum physical ChunkBanks addressable by r32uint VisBuffer (3-bit batchGroup = 8 batches x 3 banks). */
export const NANITE_MAX_BANKS = 24;

/**
 * Derive physical ChunkBank dimensions from granted device limits and mobile-safe budget defaults.
 * Budgets <= 512 MiB default to 32 MiB banks so iPhone/Jetsam can reclaim empty tail banks promptly.
 */
export function computeBankGeometry(
  limits: Pick<GPUSupportedLimits, 'maxBufferSize' | 'maxStorageBufferBindingSize'>,
  options: NaniteBankGeometryOptions = {}
): NaniteBankGeometry {
  const maxBytes = options.maxBytes ?? NANITE_DEFAULT_MAX_BYTES;
  const idleReclaimMs = options.idleReclaimMs ?? NANITE_DEFAULT_IDLE_RECLAIM_MS;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < NANITE_CHUNK_BYTES) {
    throw new RangeError('Nanite maxBytes must be a safe integer >= 16 KiB.');
  }
  if (
    options.bankBytes !== undefined &&
    (!Number.isSafeInteger(options.bankBytes) || options.bankBytes < NANITE_CHUNK_BYTES)
  ) {
    throw new RangeError('Nanite bankBytes must be a safe integer >= 16 KiB.');
  }
  if (
    options.initialBanks !== undefined &&
    (!Number.isInteger(options.initialBanks) || options.initialBanks < 0)
  ) {
    throw new RangeError('Nanite initialBanks must be a non-negative integer.');
  }
  if (typeof idleReclaimMs !== 'number' || !Number.isFinite(idleReclaimMs) || idleReclaimMs < 0) {
    throw new RangeError('Nanite idleReclaimMs must be a finite non-negative number.');
  }

  const deviceStreamLimit = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
  const deviceMax = Math.floor(deviceStreamLimit / NANITE_CHUNK_BYTES) * NANITE_CHUNK_BYTES;
  if (deviceMax < NANITE_CHUNK_BYTES) {
    throw new RangeError('Device storage buffer limit cannot hold a single 16 KiB Nanite chunk.');
  }

  const requestedBank =
    options.bankBytes ??
    (maxBytes <= NANITE_DEFAULT_MAX_BYTES ? NANITE_SMALL_BANK_BYTES : NANITE_LARGE_BANK_BYTES);
  let bankBytes = Math.min(deviceMax, Math.floor(requestedBank / NANITE_CHUNK_BYTES) * NANITE_CHUNK_BYTES);
  if (options.bankBytes === undefined && Math.floor(maxBytes / bankBytes) > NANITE_MAX_BANKS) {
    const minAutoBank = Math.ceil(maxBytes / NANITE_MAX_BANKS / NANITE_CHUNK_BYTES) * NANITE_CHUNK_BYTES;
    bankBytes = Math.min(deviceMax, Math.max(bankBytes, minAutoBank));
  }
  if (bankBytes > maxBytes) {
    bankBytes = Math.floor(maxBytes / NANITE_CHUNK_BYTES) * NANITE_CHUNK_BYTES;
  }
  bankBytes = Math.max(NANITE_CHUNK_BYTES, bankBytes);

  const chunksPerBank = bankBytes / NANITE_CHUNK_BYTES;
  const maxBanks = Math.max(1, Math.floor(maxBytes / bankBytes));
  if (maxBanks > NANITE_MAX_BANKS) {
    throw new RangeError(
      `Nanite maxBanks (${maxBanks}) exceeds 24-bank VisBuffer limit (${NANITE_MAX_BANKS}).`
    );
  }
  const initialBanks = Math.min(maxBanks, options.initialBanks ?? 1);

  return {
    maxBytes,
    bankBytes,
    chunksPerBank,
    maxBanks,
    initialBanks,
    idleReclaimMs,
  };
}

/**
 * Compute word offsets and total u32 footprint for one compact GPU cluster payload
 * using per-cluster bit-packed positions (or f32x3 fallback), bit-packed octahedral normals,
 * and UE5.9 native compressed triangle strip streams.
 */
export function computeClusterLayout(
  vertexCount: number,
  triangleCount: number,
  bitsX: number,
  bitsY: number,
  bitsZ: number,
  normBits: number,
  stripRefCount: number,
  forceF32: boolean
): NaniteClusterLayout {
  if (!Number.isInteger(vertexCount) || vertexCount < 1 || vertexCount > 256) {
    throw new RangeError('Cluster vertexCount must be an integer in 1..256.');
  }
  if (!Number.isInteger(triangleCount) || triangleCount < 0 || triangleCount > 128) {
    throw new RangeError('Cluster triangleCount must be an integer in 0..128.');
  }
  if (
    !Number.isInteger(bitsX) ||
    bitsX < 0 ||
    bitsX > 24 ||
    !Number.isInteger(bitsY) ||
    bitsY < 0 ||
    bitsY > 24 ||
    !Number.isInteger(bitsZ) ||
    bitsZ < 0 ||
    bitsZ > 24
  ) {
    throw new RangeError('Cluster position bit widths must be integers in 0..24.');
  }
  if (!Number.isInteger(normBits) || normBits < 0 || normBits > NANITE_MAX_NORMAL_BITS) {
    throw new RangeError(`Cluster normBits must be an integer in 0..${NANITE_MAX_NORMAL_BITS}.`);
  }
  if (!Number.isInteger(stripRefCount) || stripRefCount < 0) {
    throw new RangeError('Cluster stripRefCount must be a non-negative integer.');
  }

  const resolvedForceF32 =
    forceF32 ||
    bitsX > NANITE_MAX_POSITION_BITS ||
    bitsY > NANITE_MAX_POSITION_BITS ||
    bitsZ > NANITE_MAX_POSITION_BITS;
  const sumPosBits = bitsX + bitsY + bitsZ;
  const posWords = resolvedForceF32 ? vertexCount * 3 : Math.ceil((vertexCount * sumPosBits) / 32);
  const normalWordOffset = NANITE_CLUSTER_HEADER_WORDS + posWords;
  const normWords = Math.ceil((vertexCount * normBits * 2) / 32);
  const stripWordOffset = triangleCount > 0 ? normalWordOffset + normWords : 0;
  const stripDwords = Math.ceil(triangleCount / 32);
  const stripMaskWords = stripDwords * 3;
  // Cover all 5-bit reference reads plus 1 trailing zero-guard word; negative offset reads land in stripMaskWords.
  const indexDataWords = triangleCount > 0 ? Math.floor((stripRefCount * 5) / 32) + 2 : 0;
  const stripWords = triangleCount > 0 ? 2 + stripMaskWords + indexDataWords : 0;
  const totalWords = normalWordOffset + normWords + stripWords;

  return {
    forceF32: resolvedForceF32,
    posWords,
    normalWordOffset,
    normWords,
    stripWordOffset,
    stripDwords,
    indexDataWords,
    stripWords,
    totalWords,
  };
}

/** Pack cluster header word 0 using 9 bits for vertexCount (1..256) and bits 25..27 for uvSetCount (0..4). */
export function packClusterHeaderWord0(
  vertexCount: number,
  triangleCount: number,
  flags: number,
  normBits: number,
  uvSetCount = 0
): number {
  if (!Number.isInteger(vertexCount) || vertexCount < 1 || vertexCount > 256) {
    throw new RangeError('vertexCount must be in 1..256.');
  }
  if (!Number.isInteger(triangleCount) || triangleCount < 0 || triangleCount > 128) {
    throw new RangeError('triangleCount must be in 0..128.');
  }
  if (!Number.isInteger(uvSetCount) || uvSetCount < 0 || uvSetCount > NANITE_MAX_UV_SETS) {
    throw new RangeError(`uvSetCount (${uvSetCount}) must be in 0..${NANITE_MAX_UV_SETS}.`);
  }
  return (
    ((vertexCount & 0x1ff) |
      ((triangleCount & 0xff) << 9) |
      ((flags & 0x7) << 17) |
      ((normBits & 0x1f) << 20) |
      ((uvSetCount & NANITE_CLUSTER_UV_COUNT_MASK) << NANITE_CLUSTER_UV_COUNT_SHIFT)) >>>
    0
  );
}

/** Pack per-axis position quantization bit widths and their sum into cluster header word 5. */
export function packPosBits(bx: number, by: number, bz: number, uvWordOffset = 0): number {
  if (!Number.isInteger(uvWordOffset) || uvWordOffset < 0 || uvWordOffset > 0x7ff) {
    throw new RangeError('Cluster uvWordOffset must be an integer in 0..2047.');
  }
  const sum = bx + by + bz;
  return (
    ((bx & 0x1f) |
      ((by & 0x1f) << 5) |
      ((bz & 0x1f) << 10) |
      ((sum & 0x3f) << 15) |
      ((uvWordOffset & 0x7ff) << 21)) >>>
    0
  );
}

/** Unpack [bx, by, bz, sumPosBits] from cluster header word 5. */
export function unpackPosBits(packed: number): [number, number, number, number] {
  const u = packed >>> 0;
  const bx = u & 0x1f;
  const by = (u >>> 5) & 0x1f;
  const bz = (u >>> 10) & 0x1f;
  const sum = (u >>> 15) & 0x3f;
  return [bx, by, bz, sum];
}

/** Unpack the 11-bit cluster-relative UV0 header word offset from header word 5 (0..2047). */
export function unpackUvWordOffset(packed: number): number {
  return ((packed >>> 0) >>> 21) & 0x7ff;
}

/** Encode a unit xyz normal into octahedral quantized coordinates matching `decodeOctNormal`. */
export function encodeOctNormal(nx: number, ny: number, nz: number, normBits: number): [number, number] {
  if (normBits <= 0) {
    return [0, 0];
  }
  const len = Math.hypot(nx, ny, nz);
  let x = len > 1e-8 ? nx / len : 0;
  let y = len > 1e-8 ? ny / len : 0;
  let z = len > 1e-8 ? nz / len : 1;
  const l1 = Math.abs(x) + Math.abs(y) + Math.abs(z);
  x /= l1;
  y /= l1;
  z /= l1;
  if (z < 0) {
    const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = ox;
    y = oy;
  }
  const mask = (1 << normBits) - 1;
  const qx = Math.min(mask, Math.max(0, Math.round((x * 0.5 + 0.5) * mask)));
  const qy = Math.min(mask, Math.max(0, Math.round((y * 0.5 + 0.5) * mask)));
  return [qx, qy];
}

export interface CompactTexturedClusterInput {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs?: Float32Array | undefined;
  readonly indices: Uint16Array | Uint32Array;
  readonly normBits?: number;
}

export interface PackedCompactCluster {
  readonly words: Uint32Array<ArrayBuffer>;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly uvWordOffset: number;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
}

/**
 * Pack one <=256-vertex, <=128-triangle cluster directly into the unified 16 KiB ChunkBank ABI
 * (F32 positions, bit-packed octahedral normals, 1-word raw triangle tuples, and optional 16-bit local-range UV0).
 */
export function packCompactTexturedCluster(input: CompactTexturedClusterInput): PackedCompactCluster {
  const vertexCount = Math.floor(input.positions.length / 3);
  const triangleCount = Math.floor(input.indices.length / 3);
  if (vertexCount < 1 || vertexCount > 256) {
    throw new RangeError(`Compact cluster vertexCount (${vertexCount}) must be in 1..256.`);
  }
  if (triangleCount < 1 || triangleCount > 128) {
    throw new RangeError(`Compact cluster triangleCount (${triangleCount}) must be in 1..128.`);
  }
  const normBits = input.normBits ?? 10;
  if (!Number.isInteger(normBits) || normBits < 0 || normBits > NANITE_MAX_NORMAL_BITS) {
    throw new RangeError(`Compact cluster normBits (${normBits}) must be in 0..${NANITE_MAX_NORMAL_BITS}.`);
  }
  const hasUv = input.uvs !== undefined && input.uvs.length >= vertexCount * 2;
  const posWords = vertexCount * 3;
  const normalWordOffset = NANITE_CLUSTER_HEADER_WORDS + posWords;
  const normWords = Math.ceil((vertexCount * normBits * 2) / 32);
  const stripWordOffset = normalWordOffset + normWords;
  const triWords = triangleCount;
  const uvWordOffset = hasUv ? stripWordOffset + triWords : 0;
  const uvWords = hasUv ? 4 + vertexCount : 0;
  const totalWords = stripWordOffset + triWords + uvWords;
  if (totalWords > NANITE_CHUNK_WORDS) {
    throw new RangeError(`Compact cluster (${totalWords} words) exceeds 16 KiB chunk capacity.`);
  }
  if (uvWordOffset > 0x7ff) {
    throw new RangeError(`Compact cluster uvWordOffset (${uvWordOffset}) exceeds 11-bit header field.`);
  }

  const buffer = new ArrayBuffer(totalWords * 4);
  const words = new Uint32Array(buffer);
  const floats = new Float32Array(buffer);
  const flags =
    NANITE_CLUSTER_FLAG_F32_POS | NANITE_CLUSTER_FLAG_RAW_TRIS | (hasUv ? NANITE_CLUSTER_FLAG_HAS_UV0 : 0);

  words[0] = packClusterHeaderWord0(vertexCount, triangleCount, flags, normBits);
  words[1] = 0;
  words[2] = 0;
  words[3] = 0;
  floats[4] = 1;
  words[5] = packPosBits(0, 0, 0, uvWordOffset);
  words[6] = normalWordOffset;
  words[7] = stripWordOffset;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let v = 0; v < vertexCount; v++) {
    const px = input.positions[v * 3]!;
    const py = input.positions[v * 3 + 1]!;
    const pz = input.positions[v * 3 + 2]!;
    floats[NANITE_CLUSTER_HEADER_WORDS + v * 3] = px;
    floats[NANITE_CLUSTER_HEADER_WORDS + v * 3 + 1] = py;
    floats[NANITE_CLUSTER_HEADER_WORDS + v * 3 + 2] = pz;
    if (px < minX) {
      minX = px;
    }
    if (py < minY) {
      minY = py;
    }
    if (pz < minZ) {
      minZ = pz;
    }
    if (px > maxX) {
      maxX = px;
    }
    if (py > maxY) {
      maxY = py;
    }
    if (pz > maxZ) {
      maxZ = pz;
    }

    if (normBits > 0) {
      const nx = input.normals[v * 3] ?? 0;
      const ny = input.normals[v * 3 + 1] ?? 0;
      const nz = input.normals[v * 3 + 2] ?? 1;
      const [qx, qy] = encodeOctNormal(nx, ny, nz, normBits);
      const bitBase = v * normBits * 2;
      writeBitField(words, normalWordOffset, bitBase, normBits, qx);
      writeBitField(words, normalWordOffset, bitBase + normBits, normBits, qy);
    }
  }

  for (let t = 0; t < triangleCount; t++) {
    const i0 = input.indices[t * 3]!;
    const i1 = input.indices[t * 3 + 1]!;
    const i2 = input.indices[t * 3 + 2]!;
    if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
      throw new RangeError('Compact cluster triangle index out of vertex bounds.');
    }
    words[stripWordOffset + t] = ((i0 & 0xff) | ((i1 & 0xff) << 8) | ((i2 & 0xff) << 16)) >>> 0;
  }

  if (hasUv) {
    const uvs = input.uvs!;
    let minU = Infinity;
    let minV = Infinity;
    let maxU = -Infinity;
    let maxV = -Infinity;
    for (let v = 0; v < vertexCount; v++) {
      const u = uvs[v * 2]!;
      const vv = uvs[v * 2 + 1]!;
      if (u < minU) {
        minU = u;
      }
      if (vv < minV) {
        minV = vv;
      }
      if (u > maxU) {
        maxU = u;
      }
      if (vv > maxV) {
        maxV = vv;
      }
    }
    const spanU = maxU - minU;
    const spanV = maxV - minV;
    const scaleU = spanU > 1e-9 ? spanU / 65535 : 0;
    const scaleV = spanV > 1e-9 ? spanV / 65535 : 0;
    const invSpanU = spanU > 1e-9 ? 65535 / spanU : 0;
    const invSpanV = spanV > 1e-9 ? 65535 / spanV : 0;
    floats[uvWordOffset] = minU;
    floats[uvWordOffset + 1] = minV;
    floats[uvWordOffset + 2] = scaleU;
    floats[uvWordOffset + 3] = scaleV;
    for (let v = 0; v < vertexCount; v++) {
      const qu = Math.min(65535, Math.max(0, Math.round((uvs[v * 2]! - minU) * invSpanU)));
      const qv = Math.min(65535, Math.max(0, Math.round((uvs[v * 2 + 1]! - minV) * invSpanV)));
      words[uvWordOffset + 4 + v] = (qu | (qv << 16)) >>> 0;
    }
  }

  return {
    words,
    vertexCount,
    triangleCount,
    uvWordOffset,
    aabbMin: [minX, minY, minZ],
    aabbMax: [maxX, maxY, maxZ],
  };
}

/** Read an unsigned bit field (width in 0..24) across 32-bit words without shift >= 32 UB. */
export function readBitField(words: Uint32Array, baseWord: number, bitOffset: number, width: number): number {
  if (width === 0) {
    return 0;
  }
  const wordIdx = baseWord + (bitOffset >>> 5);
  const shift = bitOffset & 31;
  const mask = ((1 << width) - 1) >>> 0;
  let val = words[wordIdx]! >>> shift;
  if (shift + width > 32) {
    val |= (words[wordIdx + 1]! << (32 - shift)) >>> 0;
  }
  return (val & mask) >>> 0;
}

/** Write an unsigned bit field (width in 0..24) into pre-zeroed 32-bit words. */
export function writeBitField(
  words: Uint32Array,
  baseWord: number,
  bitOffset: number,
  width: number,
  rawValue: number
): void {
  if (width === 0) {
    return;
  }
  const mask = ((1 << width) - 1) >>> 0;
  const value = (rawValue >>> 0) & mask;
  const wordIdx = baseWord + (bitOffset >>> 5);
  const shift = bitOffset & 31;
  words[wordIdx] = (words[wordIdx]! | ((value << shift) >>> 0)) >>> 0;
  if (shift + width > 32) {
    words[wordIdx + 1] = (words[wordIdx + 1]! | (value >>> (32 - shift))) >>> 0;
  }
}

/** Count total 5-bit reference indices emitted by a cluster's UE5.9 triangle strip bitmasks. */
export function countClusterStripRefs(view: DataView, stripByteOffset: number, triCount: number): number {
  if (triCount <= 0) {
    return 0;
  }
  const dwords = Math.ceil(triCount / 32);
  let refs = 0;
  for (let d = 0; d < dwords; d++) {
    const base = stripByteOffset + d * 12;
    const s = view.getUint32(base, true);
    const l = view.getUint32(base + 4, true);
    const w = view.getUint32(base + 8, true);
    refs += popcount32(s & l) * 2 + popcount32(w);
  }
  return refs;
}

/** Conservative upper bound for strip reference count when strip bitmasks are still GPU-encoded. */
export function estimateMaxClusterStripRefs(refPrefixes: number, triCount: number): number {
  if (triCount <= 0) {
    return 0;
  }
  const dwords = Math.ceil(triCount / 32);
  const refBeforeLast = dwords > 1 ? (refPrefixes >>> ((dwords - 2) * 10)) & 1023 : 0;
  const tailTris = triCount - (dwords - 1) * 32;
  return refBeforeLast + tailTris * 3;
}

/** Decode octahedral quantized normal coordinates at `normBits` into unit xyz vector. */
export function decodeOctNormal(qx: number, qy: number, normBits: number): [number, number, number] {
  if (normBits <= 0) {
    return [0, 0, 1];
  }
  const mask = (1 << normBits) - 1;
  const scale = 2 / mask;
  let x = (qx & mask) * scale - 1;
  let y = (qy & mask) * scale - 1;
  const z = 1 - Math.abs(x) - Math.abs(y);
  const t = Math.min(1, Math.max(0, -z));
  x += x >= 0 ? -t : t;
  y += y >= 0 ? -t : t;
  const length = Math.hypot(x, y, z);
  return length > 0 ? [x / length, y / length, z / length] : [0, 0, 1];
}

/** Read and decode one vertex's bit-packed octahedral normal from `chunkBank`. */
export function unpackBitOctNormal(
  words: Uint32Array,
  normalBaseWord: number,
  localVertex: number,
  normBits: number
): [number, number, number] {
  if (normBits <= 0) {
    return [0, 0, 1];
  }
  const bitBase = localVertex * normBits * 2;
  const qx = readBitField(words, normalBaseWord, bitBase, normBits);
  const qy = readBitField(words, normalBaseWord, bitBase + normBits, normBits);
  return decodeOctNormal(qx, qy, normBits);
}

function stripBitMask(value: number, index: number): number {
  return -((value >>> (index & 31)) & 1);
}

function stripIndexBitsCpu(words: Uint32Array, indexBaseWord: number, offset: number): number {
  const wordIdx = indexBaseWord + (offset >> 5);
  const shift = offset & 31;
  const lo = words[wordIdx]! >>> 0;
  if (shift === 0) {
    return lo;
  }
  const hi = words[wordIdx + 1]! >>> 0;
  return ((lo >>> shift) | (hi << (32 - shift))) >>> 0;
}

/**
 * Decode one triangle from a UE5.9 native compressed triangle strip stored in `chunkBank`.
 * Ported from Epic Games UE5.9 NaniteTranscode.usf (commit 726c6b8ecaf688541ecab4dac2c4829a86afec84).
 * Copyright Epic Games, Inc. All Rights Reserved.
 */
export function decodeStripTriangleCpu(
  words: Uint32Array,
  stripBaseWord: number,
  triCount: number,
  triangle: number
): [number, number, number] {
  const dwords = Math.ceil(triCount / 32);
  const indexBaseWord = stripBaseWord + 2 + dwords * 3;
  const refPrefixes = words[stripBaseWord]! >>> 0;
  const newPrefixes = words[stripBaseWord + 1]! >>> 0;
  const dword = triangle >>> 5;
  const b = triangle & 31;
  const maskBase = stripBaseWord + 2 + dword * 3;
  const s = words[maskBase]! >>> 0;
  const l = words[maskBase + 1]! >>> 0;
  const w = words[maskBase + 2]! >>> 0;
  const sl = (s & l) >>> 0;
  const heads = ((sl | ~s) & w) >>> 0;
  const before = b === 0 ? 0 : ((1 << b) - 1) >>> 0;
  let refBefore = 0;
  let newBefore = 0;
  if (dword !== 0) {
    refBefore = (refPrefixes >>> ((dword - 1) * 10)) & 1023;
    newBefore = (newPrefixes >>> ((dword - 1) * 10)) & 1023;
  }
  const refs = refBefore + popcount32(sl & before) * 2 + popcount32(w & before);
  const news = newBefore + popcount32(s & before) * 2 + b - (refs - refBefore);
  const start = stripBitMask(s, b);
  const left = stripBitMask(l, b);
  const reference = stripBitMask(w, b);
  const previous = (news - 1) >>> 0;
  let data = stripIndexBitsCpu(words, indexBaseWord, (refs + ~start) * 5);
  let rx = 0;
  let ry = 0;
  let rz = 0;

  if (start !== 0) {
    const minus = (left << 1) + reference;
    let next = news;
    if (minus <= -1) {
      rx = (previous - (data & 31)) >>> 0;
      data >>>= 5;
    } else {
      rx = next;
      next = (next + 1) >>> 0;
    }
    if (minus <= -2) {
      ry = (previous - (data & 31)) >>> 0;
      data >>>= 5;
    } else {
      ry = next;
      next = (next + 1) >>> 0;
    }
    if (minus <= -3) {
      rz = (previous - (data & 31)) >>> 0;
    } else {
      rz = next;
    }
  } else {
    const prev = b - 1;
    const prevStart = stripBitMask(s, prev);
    const prevHead = stripBitMask(heads, prev);
    const prevNew = prevStart & (3 - ((((l >>> prev) & 1) * 2) | ((w >>> prev) & 1)));
    ry = (previous + (prevHead & (prevNew - (data & 31)))) >>> 0;
    rz = (news + (reference & (-1 - ((data >>> 5) & 31)))) >>> 0;
    const search = (s | (l ^ (left >>> 0))) & before;
    const found = 31 - Math.clz32(search >>> 0);
    const foundStart = stripBitMask(s, found);
    const foundBefore = found === 0 ? 0 : ((1 << found) - 1) >>> 0;
    const foundRefs = refBefore + popcount32(sl & foundBefore) * 2 + popcount32(w & foundBefore);
    const foundNews = newBefore + popcount32(s & foundBefore) * 2 + found - (foundRefs - refBefore);
    const foundCount = ((l >>> found) & 1) * 2 + ((w >>> found) & 1);
    const readOffset = foundStart !== 0 ? left : 1;
    const foundIndex =
      (foundNews - 1 - (stripIndexBitsCpu(words, indexBaseWord, (foundRefs - readOffset) * 5) & 31)) >>> 0;
    const condition = foundStart !== 0 ? foundCount >= 1 - left : stripBitMask(heads, found - 1) !== 0;
    const foundNew = foundNews + (foundStart !== 0 ? left & (foundCount === 0 ? 1 : 0) : -1);
    rx = condition ? foundIndex : foundNew >>> 0;
    if (left !== 0) {
      const tmp = ry;
      ry = rz;
      rz = tmp;
    }
  }

  if (ry < Math.min(rx, rz)) {
    return [ry, rz, rx];
  }
  if (rz < Math.min(rx, ry)) {
    return [rz, rx, ry];
  }
  return [rx, ry, rz];
}
