// Meshoptimizer algorithm: MIT, Copyright (C) 2016-2026 Arseny Kapoulkine.
// Derived from the owned legacy NpvgMeshoptGpuDecoder.js, SHA256 9f3de9111b633bdc6bf443628808f459aa4d1fb968e224db1b922d2375e37ad9.
// Extended to stride12 and indexSequence; native pages remain independently encoded.

const MODE_VERTEX: u32 = 0u;
const MODE_TRIANGLES: u32 = 1u;
const MAX_VERTEX_STRIDE: u32 = 12u;
const MAX_VERTEX_DELTAS: u32 = 3088u;

struct DecodeTask {
  sourceByteOffset: u32,
  sourceByteLength: u32,
  destinationByteOffset: u32,
  elementCount: u32,
  byteStride: u32,
  mode: u32,
  reserved0: u32,
  reserved1: u32,
};

@group(0) @binding(0) var<storage, read> sourceWords: array<u32>;
@group(0) @binding(1) var<storage, read> tasks: array<DecodeTask>;
@group(0) @binding(2) var<storage, read_write> destinationWords: array<u32>;
@group(0) @binding(3) var<storage, read_write> statuses: array<u32>;

var<workgroup> vertexDeltas: array<u32, 3088>;
var<workgroup> vertexPrevious: array<u32, 12>;
var<workgroup> vertexChannels: array<u32, 3>;
var<workgroup> indexEdgeFifo: array<u32, 32>;
var<workgroup> indexVertexFifo: array<u32, 16>;
// Codex, 2026-09-17: logical FIFO position zero is the newest value. Ring
// heads avoid shifting 16/32 entries for every decoded vertex/edge insertion.
var<private> indexVertexHead: u32;
var<private> indexEdgeHead: u32;
var<workgroup> indexDataByteOffset: u32;
var<workgroup> indexLast: i32;

fn readSourceByte(absoluteByteOffset: u32) -> u32 {
  let word = sourceWords[absoluteByteOffset / 4u];
  return (word >> ((absoluteByteOffset & 3u) * 8u)) & 0xffu;
}

fn writeDestinationByte(absoluteByteOffset: u32, value: u32) {
  let wordOffset = absoluteByteOffset / 4u;
  let shift = (absoluteByteOffset & 3u) * 8u;
  let mask = 0xffu << shift;
  destinationWords[wordOffset] =
    (destinationWords[wordOffset] & ~mask) | ((value & 0xffu) << shift);
}

fn decodeZigZag(value: u32) -> i32 {
  let magnitude = i32(value >> 1u);
  return select(magnitude, -magnitude - 1, (value & 1u) != 0u);
}

fn vertexHeaderModeBits(
  version: u32,
  controlMode: u32,
  mode: u32,
) -> u32 {
  if (version == 0u) {
    return select(
      select(0u, 2u, mode == 1u),
      select(4u, 8u, mode == 3u),
      mode >= 2u,
    );
  }
  if (controlMode == 0u) {
    return select(
      select(0u, 1u, mode == 1u),
      select(2u, 4u, mode == 3u),
      mode >= 2u,
    );
  }
  return select(
    select(1u, 2u, mode == 1u),
    select(4u, 8u, mode == 3u),
    mode >= 2u,
  );
}

fn rotateRight(value: u32, shift: u32) -> u32 {
  if (shift == 0u) {
    return value;
  }
  return (value >> shift) | (value << (32u - shift));
}

fn decodeVertexTask(taskIndex: u32, task: DecodeTask) {
  let sourceBase = task.sourceByteOffset;
  let header = readSourceByte(sourceBase);
  let version = header & 0x0fu;
  if (
    (header != 0xa0u && header != 0xa1u) ||
    task.elementCount == 0u ||
    task.byteStride == 0u ||
    task.byteStride > MAX_VERTEX_STRIDE ||
    (task.byteStride & 3u) != 0u
  ) {
    statuses[taskIndex] = 1u;
    return;
  }

  let maximumBlockElements = min(
    (0x2000u / task.byteStride) & ~0x0fu,
    0x100u,
  );
  let tailSize = select(
    task.byteStride,
    task.byteStride + task.byteStride / 4u,
    version != 0u,
  );
  let paddedTailSize = max(tailSize, select(32u, 24u, version != 0u));
  if (task.sourceByteLength <= 1u + paddedTailSize) {
    statuses[taskIndex] = 2u;
    return;
  }
  let tailDataByteOffset =
    sourceBase + task.sourceByteLength - tailSize;
  for (var byte = 0u; byte < task.byteStride; byte += 1u) {
    vertexPrevious[byte] = readSourceByte(tailDataByteOffset + byte);
  }
  if (version != 0u) {
    for (
      var channel = 0u;
      channel < task.byteStride / 4u;
      channel += 1u
    ) {
      vertexChannels[channel] = readSourceByte(
        tailDataByteOffset + task.byteStride + channel,
      );
    }
  }

  var sourceByteOffset = sourceBase + 1u;
  for (
    var destinationElementBase = 0u;
    destinationElementBase < task.elementCount;
    destinationElementBase += maximumBlockElements
  ) {
    let blockElementCount = min(
      task.elementCount - destinationElementBase,
      maximumBlockElements,
    );
    let groupCount = (blockElementCount + 15u) / 16u;
    let headerByteCount = (groupCount + 3u) / 4u;
    let controlBitsByteOffset = sourceByteOffset;
    if (version != 0u) {
      sourceByteOffset += task.byteStride / 4u;
    }

    // Codex, 2026-09-17: each encoded group overwrites its own deltas. Clear
    // only omitted zero groups so dense blocks do not pay a second full write.
    for (var byte = 0u; byte < task.byteStride; byte += 1u) {
      let deltaBase = byte * blockElementCount;
      var controlMode = 0u;
      if (version != 0u) {
        controlMode =
          (readSourceByte(controlBitsByteOffset + byte / 4u) >>
            ((byte & 3u) * 2u)) &
          3u;
      }
      if (controlMode == 2u) {
        for (var element = 0u; element < blockElementCount; element += 1u) {
          vertexDeltas[deltaBase + element] = 0u;
        }
        continue;
      }
      if (controlMode == 3u) {
        for (
          var element = 0u;
          element < blockElementCount;
          element += 1u
        ) {
          vertexDeltas[deltaBase + element] =
            readSourceByte(sourceByteOffset + element);
        }
        sourceByteOffset += blockElementCount;
        continue;
      }

      let headerBitsByteOffset = sourceByteOffset;
      sourceByteOffset += headerByteCount;
      for (var group = 0u; group < groupCount; group += 1u) {
        let mode =
          (readSourceByte(headerBitsByteOffset + group / 4u) >>
            ((group & 3u) * 2u)) &
          3u;
        let modeBits = vertexHeaderModeBits(version, controlMode, mode);
        let deltaOffset = deltaBase + group * 16u;
        if (modeBits == 0u) {
          for (var element = 0u; element < 16u; element += 1u) {
            vertexDeltas[deltaOffset + element] = 0u;
          }
          continue;
        }
        if (modeBits == 1u) {
          let packedBase = sourceByteOffset;
          sourceByteOffset += 2u;
          for (var valueIndex = 0u; valueIndex < 16u; valueIndex += 1u) {
            var delta =
              (readSourceByte(packedBase + valueIndex / 8u) >>
                (valueIndex & 7u)) &
              1u;
            if (delta == 1u) {
              delta = readSourceByte(sourceByteOffset);
              sourceByteOffset += 1u;
            }
            vertexDeltas[deltaOffset + valueIndex] = delta;
          }
          continue;
        }
        if (modeBits == 2u) {
          let packedBase = sourceByteOffset;
          sourceByteOffset += 4u;
          for (var valueIndex = 0u; valueIndex < 16u; valueIndex += 1u) {
            let shift = 6u - ((valueIndex & 3u) * 2u);
            var delta =
              (readSourceByte(packedBase + valueIndex / 4u) >> shift) & 3u;
            if (delta == 3u) {
              delta = readSourceByte(sourceByteOffset);
              sourceByteOffset += 1u;
            }
            vertexDeltas[deltaOffset + valueIndex] = delta;
          }
          continue;
        }
        if (modeBits == 4u) {
          let packedBase = sourceByteOffset;
          sourceByteOffset += 8u;
          for (var valueIndex = 0u; valueIndex < 16u; valueIndex += 1u) {
            let shift = 4u - ((valueIndex & 1u) * 4u);
            var delta =
              (readSourceByte(packedBase + valueIndex / 2u) >> shift) & 15u;
            if (delta == 15u) {
              delta = readSourceByte(sourceByteOffset);
              sourceByteOffset += 1u;
            }
            vertexDeltas[deltaOffset + valueIndex] = delta;
          }
          continue;
        }
        for (var valueIndex = 0u; valueIndex < 16u; valueIndex += 1u) {
          vertexDeltas[deltaOffset + valueIndex] =
            readSourceByte(sourceByteOffset + valueIndex);
        }
        sourceByteOffset += 16u;
      }
    }

    // Vertex strides and output ranges are word-aligned. Keep the recurrence for each
    // channel in registers and write its complete word once per element.
    let strideWords = task.byteStride / 4u;
    let blockWord = task.destinationByteOffset / 4u + destinationElementBase * strideWords;
    for (var channel = 0u; channel < strideWords; channel++) {
      let byte = 4u * channel;
      let first = byte * blockElementCount;
      let mode = select(0u, vertexChannels[channel] & 3u, version != 0u);
      var previous = vertexPrevious[byte] |
        (vertexPrevious[byte + 1u] << 8u) |
        (vertexPrevious[byte + 2u] << 16u) |
        (vertexPrevious[byte + 3u] << 24u);
      let rotation = vertexChannels[channel] >> 4u;
      if (mode == 3u) {
        statuses[taskIndex] = 3u;
        return;
      }
      for (var element = 0u; element < blockElementCount; element++) {
        let lane = first + element;
        let d0 = vertexDeltas[lane];
        let d1 = vertexDeltas[lane + blockElementCount];
        let d2 = vertexDeltas[lane + 2u * blockElementCount];
        let d3 = vertexDeltas[lane + 3u * blockElementCount];
        if (mode == 0u) {
          let x = (previous + bitcast<u32>(decodeZigZag(d0))) & 255u;
          let y = ((previous >> 8u) + bitcast<u32>(decodeZigZag(d1))) & 255u;
          let z = ((previous >> 16u) + bitcast<u32>(decodeZigZag(d2))) & 255u;
          let w = ((previous >> 24u) + bitcast<u32>(decodeZigZag(d3))) & 255u;
          previous = x | (y << 8u) | (z << 16u) | (w << 24u);
        } else if (mode == 1u) {
          let x = (previous + bitcast<u32>(decodeZigZag(d0 | (d1 << 8u)))) & 65535u;
          let y = (previous >> 16u) + bitcast<u32>(decodeZigZag(d2 | (d3 << 8u)));
          previous = x | (y << 16u);
        } else {
          let delta = d0 | (d1 << 8u) | (d2 << 16u) | (d3 << 24u);
          previous ^= rotateRight(delta, rotation);
        }
        destinationWords[blockWord + element * strideWords + channel] = previous;
      }
      vertexPrevious[byte] = previous & 255u;
      vertexPrevious[byte + 1u] = (previous >> 8u) & 255u;
      vertexPrevious[byte + 2u] = (previous >> 16u) & 255u;
      vertexPrevious[byte + 3u] = previous >> 24u;
    }
  }

  if (
    sourceByteOffset !=
    sourceBase + task.sourceByteLength - paddedTailSize
  ) {
    statuses[taskIndex] = 4u;
  }
}

fn pushIndexVertex(value: u32) {
  indexVertexHead = (indexVertexHead + 15u) & 15u;
  indexVertexFifo[indexVertexHead] = value;
}

fn pushIndexEdge(value: u32) {
  indexEdgeHead = (indexEdgeHead + 31u) & 31u;
  indexEdgeFifo[indexEdgeHead] = value;
}

fn readIndexLeb128(sourceBase: u32) -> u32 {
  var result = 0u;
  var shift = 0u;
  loop {
    let value = readSourceByte(sourceBase + indexDataByteOffset);
    indexDataByteOffset += 1u;
    result |= (value & 0x7fu) << shift;
    if (value < 0x80u) {
      return result;
    }
    shift += 7u;
  }
}

fn decodeIndexValue(value: u32) -> u32 {
  indexLast += decodeZigZag(value);
  return bitcast<u32>(indexLast);
}

fn writeTriangleIndex(task: DecodeTask, indexOffset: u32, value: u32) {
  let destinationByteOffset =
    task.destinationByteOffset + indexOffset * task.byteStride;
  writeDestinationByte(destinationByteOffset, value);
  writeDestinationByte(destinationByteOffset + 1u, value >> 8u);
  if (task.byteStride == 4u) {
    writeDestinationByte(destinationByteOffset + 2u, value >> 16u);
    writeDestinationByte(destinationByteOffset + 3u, value >> 24u);
  }
}

fn decodeTriangleTask(taskIndex: u32, task: DecodeTask) {
  let sourceBase = task.sourceByteOffset;
  if (
    readSourceByte(sourceBase) != 0xe1u ||
    task.elementCount == 0u ||
    task.elementCount % 3u != 0u ||
    (task.byteStride != 2u && task.byteStride != 4u) ||
    task.sourceByteLength <= 17u
  ) {
    statuses[taskIndex] = 5u;
    return;
  }

  for (var index = 0u; index < 32u; index += 1u) {
    indexEdgeFifo[index] = 0u;
  }
  for (var index = 0u; index < 16u; index += 1u) {
    indexVertexFifo[index] = 0u;
  }
  indexVertexHead = 0u;
  indexEdgeHead = 0u;
  let triangleCount = task.elementCount / 3u;
  var codeByteOffset = 1u;
  indexDataByteOffset = codeByteOffset + triangleCount;
  let codeAuxByteOffset = task.sourceByteLength - 16u;
  var next = 0u;
  indexLast = 0;
  var destinationIndex = 0u;

  for (var triangle = 0u; triangle < triangleCount; triangle += 1u) {
    let code = readSourceByte(sourceBase + codeByteOffset);
    codeByteOffset += 1u;
    let high = code >> 4u;
    let low = code & 15u;
    var a = 0u;
    var b = 0u;
    var c = 0u;

    if (high < 15u) {
      a = indexEdgeFifo[(indexEdgeHead + high * 2u) & 31u];
      b = indexEdgeFifo[(indexEdgeHead + high * 2u + 1u) & 31u];
      if (low == 0u) {
        c = next;
        next += 1u;
        pushIndexVertex(c);
      } else if (low < 13u) {
        c = indexVertexFifo[(indexVertexHead + low) & 15u];
      } else if (low == 13u) {
        indexLast -= 1;
        c = bitcast<u32>(indexLast);
        pushIndexVertex(c);
      } else if (low == 14u) {
        indexLast += 1;
        c = bitcast<u32>(indexLast);
        pushIndexVertex(c);
      } else {
        c = decodeIndexValue(readIndexLeb128(sourceBase));
        pushIndexVertex(c);
      }

      pushIndexEdge(b);
      pushIndexEdge(c);
      pushIndexEdge(c);
      pushIndexEdge(a);
    } else if (low < 14u) {
      let auxiliary = readSourceByte(sourceBase + codeAuxByteOffset + low);
      let z = auxiliary >> 4u;
      let w = auxiliary & 15u;
      a = next;
      next += 1u;
      if (z == 0u) {
        b = next;
        next += 1u;
      } else {
        b = indexVertexFifo[(indexVertexHead + z - 1u) & 15u];
      }
      if (w == 0u) {
        c = next;
        next += 1u;
      } else {
        c = indexVertexFifo[(indexVertexHead + w - 1u) & 15u];
      }
      pushIndexVertex(a);
      if (z == 0u) {
        pushIndexVertex(b);
      }
      if (w == 0u) {
        pushIndexVertex(c);
      }

      pushIndexEdge(a);
      pushIndexEdge(b);
      pushIndexEdge(b);
      pushIndexEdge(c);
      pushIndexEdge(c);
      pushIndexEdge(a);
    } else {
      let auxiliary = readSourceByte(sourceBase + indexDataByteOffset);
      indexDataByteOffset += 1u;
      if (auxiliary == 0u) {
        next = 0u;
      }
      let z = auxiliary >> 4u;
      let w = auxiliary & 15u;
      if (low == 14u) {
        a = next;
        next += 1u;
      } else {
        a = decodeIndexValue(readIndexLeb128(sourceBase));
      }
      if (z == 0u) {
        b = next;
        next += 1u;
      } else if (z == 15u) {
        b = decodeIndexValue(readIndexLeb128(sourceBase));
      } else {
        b = indexVertexFifo[(indexVertexHead + z - 1u) & 15u];
      }
      if (w == 0u) {
        c = next;
        next += 1u;
      } else if (w == 15u) {
        c = decodeIndexValue(readIndexLeb128(sourceBase));
      } else {
        c = indexVertexFifo[(indexVertexHead + w - 1u) & 15u];
      }
      pushIndexVertex(a);
      if (z == 0u || z == 15u) {
        pushIndexVertex(b);
      }
      if (w == 0u || w == 15u) {
        pushIndexVertex(c);
      }

      pushIndexEdge(a);
      pushIndexEdge(b);
      pushIndexEdge(b);
      pushIndexEdge(c);
      pushIndexEdge(c);
      pushIndexEdge(a);
    }

    writeTriangleIndex(task, destinationIndex, a);
    writeTriangleIndex(task, destinationIndex + 1u, b);
    writeTriangleIndex(task, destinationIndex + 2u, c);
    destinationIndex += 3u;
  }

  if (indexDataByteOffset > codeAuxByteOffset) {
    statuses[taskIndex] = 6u;
  }
}

@compute @workgroup_size(1)
fn decode(@builtin(workgroup_id) workgroupId: vec3u) {
  let taskIndex = workgroupId.x;
  let task = tasks[taskIndex];
  statuses[taskIndex] = 0u;
  if (task.mode == MODE_VERTEX) {
    decodeVertexTask(taskIndex, task);
  } else if (task.mode == 2u) {
    decodeIndexSequence(taskIndex, task);
  } else if (task.mode == MODE_TRIANGLES) {
    decodeTriangleTask(taskIndex, task);
  } else {
    statuses[taskIndex] = 7u;
  }
}

// Index-sequence codec0xd1: two independent delta accumulators, preserving the exact source order.
// Algorithm source: meshoptimizer/meshopt_decoder_reference.js, MIT (Arseny Kapoulkine).
fn decodeIndexSequence(taskIndex:u32, task:DecodeTask) {
  if(task.byteStride!=4u || task.sourceByteLength<5u || readSourceByte(task.sourceByteOffset)!=0xd1u) {
    statuses[taskIndex]=8u; return;
  }
  var cursor=task.sourceByteOffset+1u;
  let limit=task.sourceByteOffset+task.sourceByteLength-4u;
  var previous=array<u32,2>(0u,0u);
  for(var index=0u;index<task.elementCount;index++) {
    var value=0u;
    var finished=false;
    for(var shift=0u;shift<35u;shift+=7u) {
      if(cursor>=limit) { statuses[taskIndex]=9u;return; }
      let byte=readSourceByte(cursor);cursor++;
      if(shift==28u && byte>15u) { statuses[taskIndex]=9u;return; }
      value|=(byte&127u)<<shift;
      if(byte<128u) { finished=true;break; }
    }
    if(!finished) { statuses[taskIndex]=9u;return; }
    let stream=value&1u;
    previous[stream]+=bitcast<u32>(decodeZigZag(value>>1u));
    destinationWords[task.destinationByteOffset/4u+index]=previous[stream];
  }
  if(cursor!=limit) { statuses[taskIndex]=10u; }
}
