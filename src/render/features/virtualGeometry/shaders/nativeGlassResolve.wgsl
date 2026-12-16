struct GlassNode { next: u32, depth: f32, rg: u32, ba: u32 }
struct OitParams { width: u32, height: u32, tilesX8: u32, tilesY4: u32 }
@group(0) @binding(0) var<storage, read_write> heads: array<u32>;
@group(0) @binding(1) var<storage, read> nodes0: array<GlassNode>;
@group(0) @binding(2) var<storage, read> nodes1: array<GlassNode>;
@group(0) @binding(3) var<uniform> oitParams: OitParams;

fn loadNode(slot: u32, bank0Cap: u32) -> GlassNode {
  if (slot < bank0Cap) {
    return nodes0[slot];
  }
  return nodes1[slot - bank0Cap];
}

@vertex fn fullscreenTri(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  let pos = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(pos[vid], 0.0, 1.0);
}

fn over(front: vec4f, back: vec4f) -> vec4f {
  return front + (1.0 - front.a) * back;
}

fn unpackPremul(rg: u32, ba: u32) -> vec4f {
  let rgf = unpack2x16float(rg);
  let baf = unpack2x16float(ba);
  return vec4f(vec3f(rgf.x, rgf.y, baf.x) * baf.y, baf.y);
}

// Nearest first in Reverse-Z.
// 1-4 layer register-only fast paths (zero dynamic array indexing / VGPR spill on AMD & mobile);
// compact 8-layer insertion sort + order-independent weighted transmittance tail absorption for 9+ layers.
@fragment fn resolveGlass(@builtin(position) pixel: vec4f) -> /*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
  let xy = vec2u(pixel.xy);
  let pIdx = (((xy.y >> 2u) * oitParams.tilesX8 + (xy.x >> 3u)) << 5u) | ((xy.y & 3u) << 3u) | (xy.x & 7u);
  var link = heads[pIdx];
  if (link == 0u) {
    discard;
  }
  heads[pIdx] = 0u;

  let bank0Cap = arrayLength(&nodes0);
  let n0 = loadNode(link - 1u, bank0Cap);
  link = n0.next;
  var hasDynamic = n0.depth < 0.0;
  var nearestDepth = abs(n0.depth);
  var result = vec4f(0.0);

  if (link == 0u) {
    result = unpackPremul(n0.rg, n0.ba);
  } else {
    let n1 = loadNode(link - 1u, bank0Cap);
    link = n1.next;
    hasDynamic = hasDynamic || (n1.depth < 0.0);
    let d0 = abs(n0.depth);
    let d1 = abs(n1.depth);
    if (link == 0u) {
      let c0 = unpackPremul(n0.rg, n0.ba);
      let c1 = unpackPremul(n1.rg, n1.ba);
      if (d0 >= d1) {
        result = over(c0, c1);
        nearestDepth = d0;
      } else {
        result = over(c1, c0);
        nearestDepth = d1;
      }
    } else {
      let n2 = loadNode(link - 1u, bank0Cap);
      link = n2.next;
      hasDynamic = hasDynamic || (n2.depth < 0.0);
      if (link == 0u) {
        // 3-layer register-only sorting network (nearest = largest Reverse-Z depth).
        var a = n0;
        var b = n1;
        var c = n2;
        if (abs(b.depth) > abs(a.depth)) { let t = a; a = b; b = t; }
        if (abs(c.depth) > abs(b.depth)) { let t = b; b = c; c = t; }
        if (abs(b.depth) > abs(a.depth)) { let t = a; a = b; b = t; }
        nearestDepth = abs(a.depth);
        result = over(unpackPremul(a.rg, a.ba), over(unpackPremul(b.rg, b.ba), unpackPremul(c.rg, c.ba)));
      } else {
        let n3 = loadNode(link - 1u, bank0Cap);
        link = n3.next;
        hasDynamic = hasDynamic || (n3.depth < 0.0);
        // 4-layer register-only sorting network (5 compare-swaps).
        var a = n0;
        var b = n1;
        var c = n2;
        var d = n3;
        if (abs(b.depth) > abs(a.depth)) { let t = a; a = b; b = t; }
        if (abs(d.depth) > abs(c.depth)) { let t = c; c = d; d = t; }
        if (abs(c.depth) > abs(a.depth)) { let t = a; a = c; c = t; }
        if (abs(d.depth) > abs(b.depth)) { let t = b; b = d; d = t; }
        if (abs(c.depth) > abs(b.depth)) { let t = b; b = c; c = t; }
        if (link == 0u) {
          nearestDepth = abs(a.depth);
          let back2 = over(unpackPremul(c.rg, c.ba), unpackPremul(d.rg, d.ba));
          result = over(unpackPremul(a.rg, a.ba), over(unpackPremul(b.rg, b.ba), back2));
        } else {
          // 5+ layers: compact 8-layer exact sort with order-independent tail absorption for 9+ layers
          // (commutativity of sum/product eliminates frame-to-frame atomic arrival flicker on foliage/overdraw).
          var depths: array<f32, 8>;
          var packedRg: array<u32, 8>;
          var packedBa: array<u32, 8>;
          depths[0] = abs(a.depth); packedRg[0] = a.rg; packedBa[0] = a.ba;
          depths[1] = abs(b.depth); packedRg[1] = b.rg; packedBa[1] = b.ba;
          depths[2] = abs(c.depth); packedRg[2] = c.rg; packedBa[2] = c.ba;
          depths[3] = abs(d.depth); packedRg[3] = d.rg; packedBa[3] = d.ba;
          var count = 4u;
          var tailColorSum = vec3f(0.0);
          var tailAlphaSum = 0.0;
          var tailTrans = 1.0;

          while (link != 0u) {
            let node = loadNode(link - 1u, bank0Cap);
            link = node.next;
            hasDynamic = hasDynamic || (node.depth < 0.0);
            let nd = abs(node.depth);
            var insert = count;
            while (insert > 0u && nd > depths[insert - 1u]) {
              insert--;
            }
            if (count == 8u && insert == 8u) {
              let tc = unpackPremul(node.rg, node.ba);
              tailColorSum += tc.rgb;
              tailAlphaSum += tc.a;
              tailTrans *= (1.0 - tc.a);
              continue;
            }
            if (count == 8u) {
              let ev = unpackPremul(packedRg[7], packedBa[7]);
              tailColorSum += ev.rgb;
              tailAlphaSum += ev.a;
              tailTrans *= (1.0 - ev.a);
            }
            var j = min(count, 7u);
            while (j > insert) {
              depths[j] = depths[j - 1u];
              packedRg[j] = packedRg[j - 1u];
              packedBa[j] = packedBa[j - 1u];
              j--;
            }
            depths[insert] = nd;
            packedRg[insert] = node.rg;
            packedBa[insert] = node.ba;
            if (count < 8u) {
              count++;
            }
          }

          nearestDepth = depths[0];
          let tailAlpha = 1.0 - tailTrans;
          result = select(
            vec4f(0.0),
            vec4f(tailColorSum * (tailAlpha / max(tailAlphaSum, 1e-5)), tailAlpha),
            tailAlphaSum > 1e-5
          );
          for (var i = count; i > 0u; i--) {
            result = over(unpackPremul(packedRg[i - 1u], packedBa[i - 1u]), result);
          }
        }
      }
    }
  }
  if (hasDynamic) {
    nearestDepth = -nearestDepth;
  }
  return /*TEMPORAL_RETURN_BEGIN*/result/*TEMPORAL_RETURN_END*/;
}
