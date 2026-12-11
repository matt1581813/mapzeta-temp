struct GlassNode { next: u32, depth: f32, rg: u32, ba: u32 }
struct OitParams { width: u32, height: u32, tilesX: u32, tilesY: u32 }
@group(0) @binding(0) var<storage, read_write> heads: array<u32>;
@group(0) @binding(1) var<storage, read> nodes: array<GlassNode>;
@group(0) @binding(2) var<storage, read_write> tileSeen: array<u32>;
@group(0) @binding(3) var<storage, read> activeTiles: array<u32>;
@group(0) @binding(4) var<uniform> oitParams: OitParams;

@vertex fn tileQuad(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32
) -> @builtin(position) vec4f {
  let tileId = activeTiles[iid];
  let tx = tileId % oitParams.tilesX;
  let ty = tileId / oitParams.tilesX;
  let x0 = f32(tx * 16u);
  let y0 = f32(ty * 16u);
  let x1 = min(x0 + 16.0, f32(oitParams.width));
  let y1 = min(y0 + 16.0, f32(oitParams.height));
  var pos = vec2f(x0, y0);
  if (vid == 1u || vid == 4u) {
    pos = vec2f(x1, y0);
  } else if (vid == 2u || vid == 3u) {
    pos = vec2f(x0, y1);
  } else if (vid == 5u) {
    pos = vec2f(x1, y1);
  }
  let ndcX = (pos.x / f32(oitParams.width)) * 2.0 - 1.0;
  let ndcY = 1.0 - (pos.y / f32(oitParams.height)) * 2.0;
  return vec4f(ndcX, ndcY, 0.0, 1.0);
}

fn over(front: vec4f, back: vec4f) -> vec4f {
  return front + (1.0 - front.a) * back;
}

fn unpackPremul(rg: u32, ba: u32) -> vec4f {
  let rgf = unpack2x16float(rg);
  let baf = unpack2x16float(ba);
  return vec4f(vec3f(rgf.x, rgf.y, baf.x) * baf.y, baf.y);
}

// Nearest first in Reverse-Z. Fast-path 1-2 layers; compact 12-layer sort with tail absorption.
@fragment fn resolveGlass(@builtin(position) pixel: vec4f) -> /*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
  let xy = vec2u(pixel.xy);
  if ((xy.x & 15u) == 0u && (xy.y & 15u) == 0u) {
    tileSeen[(xy.y >> 4u) * oitParams.tilesX + (xy.x >> 4u)] = 0u;
  }
  let pIdx = xy.y * oitParams.width + xy.x;
  var link = heads[pIdx];
  if (link == 0u) {
    discard;
  }
  heads[pIdx] = 0u;

  let n0 = nodes[link - 1u];
  link = n0.next;
  var nearestDepth = n0.depth;
  var result = vec4f(0.0);

  if (link == 0u) {
    result = unpackPremul(n0.rg, n0.ba);
  } else {
    let n1 = nodes[link - 1u];
    link = n1.next;
    if (link == 0u) {
      let c0 = unpackPremul(n0.rg, n0.ba);
      let c1 = unpackPremul(n1.rg, n1.ba);
      if (n0.depth >= n1.depth) {
        result = over(c0, c1);
        nearestDepth = n0.depth;
      } else {
        result = over(c1, c0);
        nearestDepth = n1.depth;
      }
    } else {
      var depths: array<f32, 12>;
      var packedRg: array<u32, 12>;
      var packedBa: array<u32, 12>;
      depths[0] = n0.depth;
      packedRg[0] = n0.rg;
      packedBa[0] = n0.ba;
      var count = 1u;
      var tailColor = vec4f(0.0);

      // Insert second node n1.
      if (n1.depth > depths[0]) {
        depths[1] = depths[0];
        packedRg[1] = packedRg[0];
        packedBa[1] = packedBa[0];
        depths[0] = n1.depth;
        packedRg[0] = n1.rg;
        packedBa[0] = n1.ba;
      } else {
        depths[1] = n1.depth;
        packedRg[1] = n1.rg;
        packedBa[1] = n1.ba;
      }
      count = 2u;

      while (link != 0u) {
        let node = nodes[link - 1u];
        link = node.next;
        var insert = count;
        while (insert > 0u && node.depth > depths[insert - 1u]) {
          insert--;
        }
        if (count == 12u && insert == 12u) {
          tailColor = over(tailColor, unpackPremul(node.rg, node.ba));
          continue;
        }
        if (count == 12u) {
          tailColor = over(unpackPremul(packedRg[11], packedBa[11]), tailColor);
        }
        var j = min(count, 11u);
        while (j > insert) {
          depths[j] = depths[j - 1u];
          packedRg[j] = packedRg[j - 1u];
          packedBa[j] = packedBa[j - 1u];
          j--;
        }
        depths[insert] = node.depth;
        packedRg[insert] = node.rg;
        packedBa[insert] = node.ba;
        if (count < 12u) {
          count++;
        }
      }

      nearestDepth = depths[0];
      result = tailColor;
      for (var i = count; i > 0u; i--) {
        result = over(unpackPremul(packedRg[i - 1u], packedBa[i - 1u]), result);
      }
    }
  }
  return /*TEMPORAL_RETURN_BEGIN*/result/*TEMPORAL_RETURN_END*/;
}
