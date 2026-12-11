// Compact sub-page chunk transcoder. Prepended to nativePageDecode.wgsl.
// Keeps source/p/_p ABI expected by nativePageDecode.wgsl and emits bit-packed pos/normal + UE5.9 native strip clusters.
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read> p: array<u32>;
@group(0) @binding(2) var<storage, read_write> dstBank: array<atomic<u32>>;

var<private> parameterBase: u32;
fn _p(index: u32) -> u32 {
  return p[parameterBase + index];
}

var<workgroup> positionScan: array<vec4i, 256>;
var<workgroup> normalScan: array<vec2i, 256>;
var<workgroup> referenceScan: array<u32, 256>;
var<workgroup> nonReferenceToVertex: array<u32, 256>;

fn safeWordAt(address: u32) -> u32 {
  let bound = _p(37u);
  let totalBytes = select(arrayLength(&source) * 4u, bound, bound != 0u);
  if (address + 4u <= totalBytes) {
    return wordAt(address);
  }
  var result = 0u;
  for (var b = 0u; b < 4u; b++) {
    if (address + b < totalBytes) {
      result |= byteAt(address + b) << (b * 8u);
    }
  }
  return result;
}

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

@compute @workgroup_size(256)
fn transcodeIndependent(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) id: u32
) {
  let clusterIdx = group.y * numGroups.x + group.x;
  if (clusterIdx >= arrayLength(&p) / 64u) {
    return;
  }
  parameterBase = clusterIdx * 64u;
  let vCount = _p(0u);
  let triCount = _p(1u);
  let nonrefs = vCount - _p(25u);
  let dstWordBase = _p(32u);
  let flags = _p(33u);
  let normalWordOffset = _p(34u);
  let stripWordOffset = _p(35u);
  let indexDataWords = _p(36u);
  let outTriCount = select(0u, triCount, indexDataWords != 0u);
  let normBits = _p(21u);
  let isF32 = (flags & 1u) != 0u;

  let posWords = normalWordOffset - 8u;
  let normWords = (vCount * normBits * 2u + 31u) >> 5u;
  let dataWords = posWords + normWords;
  for (var i = id; i < dataWords; i += 256u) {
    atomicStore(&dstBank[dstWordBase + 8u + i], 0u);
  }

  var isReference = 0u;
  var pd = vec4i(0);
  var nd = vec2i(0);
  if (id < vCount) {
    isReference = (wordAt(_p(22u) + (id >> 5u) * 4u) >> (id & 31u)) & 1u;
  }
  if (id < nonrefs) {
    for (var a = 0u; a < 3u; a++) {
      pd[a] = delta(_p(6u), _p(7u), _p(8u), _p(9u), id * 3u + a);
    }
    for (var a = 0u; a < 2u; a++) {
      nd[a] = delta(_p(10u), _p(11u), _p(12u), _p(13u), id * 2u + a);
    }
  }
  positionScan[id] = pd;
  normalScan[id] = nd;
  referenceScan[id] = isReference;
  workgroupBarrier();

  for (var step = 1u; step < 256u; step <<= 1u) {
    var pp = vec4i(0);
    var np = vec2i(0);
    var rp = 0u;
    if (id >= step) {
      pp = positionScan[id - step];
      np = normalScan[id - step];
      rp = referenceScan[id - step];
    }
    workgroupBarrier();
    positionScan[id] += pp;
    normalScan[id] += np;
    referenceScan[id] += rp;
    workgroupBarrier();
  }

  if (id < vCount && isReference == 0u) {
    nonReferenceToVertex[id - referenceScan[id]] = id;
  }
  workgroupBarrier();

  let bx = _p(17u);
  let by = _p(18u);
  let bz = _p(19u);
  let sumPosBits = bx + by + bz;
  let scale = exp2(-f32(bitcast<i32>(_p(20u)))) * 0.01;
  if (id == 0u) {
    atomicStore(
      &dstBank[dstWordBase],
      (vCount & 0x1ffu) |
        ((outTriCount & 0xffu) << 9u) |
        ((flags & 0x7u) << 17u) |
        ((normBits & 0x1fu) << 20u)
    );
    atomicStore(&dstBank[dstWordBase + 1u], _p(14u));
    atomicStore(&dstBank[dstWordBase + 2u], _p(15u));
    atomicStore(&dstBank[dstWordBase + 3u], _p(16u));
    atomicStore(&dstBank[dstWordBase + 4u], bitcast<u32>(scale));
    let packedPosBits = (bx & 0x1fu) | ((by & 0x1fu) << 5u) | ((bz & 0x1fu) << 10u) | ((sumPosBits & 0x3fu) << 15u);
    atomicStore(&dstBank[dstWordBase + 5u], select(packedPosBits, 0u, isF32));
    atomicStore(&dstBank[dstWordBase + 6u], normalWordOffset);
    atomicStore(&dstBank[dstWordBase + 7u], select(0u, stripWordOffset, outTriCount != 0u));
  }

  if (id < nonrefs) {
    let dstLocalV = nonReferenceToVertex[id];
    var qxyz = vec3u(0u);
    for (var a = 0u; a < 3u; a++) {
      let width = _p(17u + a);
      qxyz[a] = select(0u, u32((positionScan[id][a] + i32((1u << width) >> 1u)) & i32((1u << width) - 1u)), width != 0u);
    }
    if (!isF32) {
      let bitBase = dstLocalV * sumPosBits;
      writeBitsAtomic(dstWordBase + 8u, bitBase, bx, qxyz.x);
      writeBitsAtomic(dstWordBase + 8u, bitBase + bx, by, qxyz.y);
      writeBitsAtomic(dstWordBase + 8u, bitBase + bx + by, bz, qxyz.z);
    } else {
      let posBase = dstWordBase + 8u + dstLocalV * 3u;
      for (var a = 0u; a < 3u; a++) {
        let coord = f32(bitcast<i32>(_p(14u + a)) + i32(qxyz[a])) * scale;
        atomicStore(&dstBank[posBase + a], bitcast<u32>(coord));
      }
    }
    if (normBits > 0u) {
      let nMask = (1u << normBits) - 1u;
      let nx = u32(normalScan[id].x) & nMask;
      let ny = u32(normalScan[id].y) & nMask;
      let nBitBase = dstLocalV * normBits * 2u;
      writeBitsAtomic(dstWordBase + normalWordOffset, nBitBase, normBits, nx);
      writeBitsAtomic(dstWordBase + normalWordOffset, nBitBase + normBits, normBits, ny);
    }
  }

  if (outTriCount != 0u) {
    let stripBase = dstWordBase + stripWordOffset;
    let stripDwords = (outTriCount + 31u) >> 5u;
    let stripMaskWords = stripDwords * 3u;
    if (id == 0u) {
      atomicStore(&dstBank[stripBase], _p(4u));
      atomicStore(&dstBank[stripBase + 1u], _p(5u));
    }
    if (id < stripMaskWords) {
      atomicStore(&dstBank[stripBase + 2u + id], safeWordAt(_p(2u) + id * 4u));
    }
    for (var j = id; j + 1u < indexDataWords; j += 256u) {
      atomicStore(&dstBank[stripBase + 2u + stripMaskWords + j], safeWordAt(_p(3u) + j * 4u));
    }
    if (id == 0u) {
      atomicStore(&dstBank[stripBase + 2u + stripMaskWords + indexDataWords - 1u], 0u);
    }
  }
}
