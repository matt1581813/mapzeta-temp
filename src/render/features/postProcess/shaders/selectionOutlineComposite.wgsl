// Post-tonemap/post-TAA screen-space distance-field outline composite with configurable X-Ray occluded contour.
struct OutlineCompositeParams {
  // x: width, y: height, z: maxRadiusPx (1..8), w: tilesX
  info: vec4u,
}

struct OutlineGroupStyle {
  visibleColor: vec4f,
  occludedColor: vec4f,
  // x: widthPx, y: xrayEnabled (0/1), z: xrayDash (0/1), w: xrayFillAlpha (0..0.5)
  params: vec4f,
}

@group(0) @binding(0) var<uniform> cp: OutlineCompositeParams;
@group(0) @binding(1) var outlineMask: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> groupStyles: array<OutlineGroupStyle>;
@group(0) @binding(3) var<storage, read> tileActive: array<u32>;

@vertex
fn outlineFullscreenVertex(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  let x = select(-1.0, 3.0, vid == 1u);
  let y = select(-1.0, 3.0, vid == 2u);
  return vec4f(x, y, 0.0, 1.0);
}

fn readMaskIds(px: vec2i, dims: vec2i) -> vec2u {
  let clamped = clamp(px, vec2i(0), dims - vec2i(1));
  let sampleVal = textureLoad(outlineMask, clamped, 0).rg;
  return vec2u(u32(sampleVal.r * 255.0 + 0.5), u32(sampleVal.g * 255.0 + 0.5));
}

@fragment
fn outlineCompositeFragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let dims = vec2i(i32(cp.info.x), i32(cp.info.y));
  let px = vec2i(pos.xy);
  if (px.x >= dims.x || px.y >= dims.y) {
    discard;
  }
  let tileIdx = (u32(px.y) >> 4u) * cp.info.w + (u32(px.x) >> 4u);
  if (tileActive[tileIdx] == 0u) {
    discard;
  }

  let center = readMaskIds(px, dims);
  let visCenter = center.x;
  let occCenter = center.y;
  let radius = i32(cp.info.z);

  var bestVisDist = 1e9;
  var bestVisGroup = 0u;
  var bestOccDist = 1e9;
  var bestOccGroup = 0u;

  for (var dy = -radius; dy <= radius; dy++) {
    for (var dx = -radius; dx <= radius; dx++) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let d2 = f32(dx * dx + dy * dy);
      let d = sqrt(d2);
      if (d > f32(radius) + 0.5) {
        continue;
      }
      let n = readMaskIds(px + vec2i(dx, dy), dims);
      let nVis = n.x;
      if (nVis != 0u && nVis != visCenter) {
        let style = groupStyles[nVis];
        if (d <= style.params.x + 0.5 && d < bestVisDist) {
          bestVisDist = d;
          bestVisGroup = nVis;
        }
      }
      if (visCenter == 0u) {
        let nOcc = n.y;
        if (nOcc != 0u && nOcc != occCenter) {
          let style = groupStyles[nOcc];
          if (style.params.y >= 0.5 && d <= style.params.x + 0.5 && d < bestOccDist) {
            bestOccDist = d;
            bestOccGroup = nOcc;
          }
        }
      }
    }
  }

  if (bestVisGroup != 0u) {
    let style = groupStyles[bestVisGroup];
    let cov = clamp(style.params.x + 0.5 - bestVisDist, 0.0, 1.0);
    let alpha = style.visibleColor.a * cov;
    if (alpha > 0.001) {
      return vec4f(style.visibleColor.rgb, alpha);
    }
  }

  if (visCenter == 0u && bestOccGroup != 0u) {
    let style = groupStyles[bestOccGroup];
    var cov = clamp(style.params.x + 0.5 - bestOccDist, 0.0, 1.0);
    if (style.params.z >= 0.5) {
      let dash = step(0.45, fract((pos.x + pos.y) * 0.08));
      cov = cov * mix(0.22, 1.0, dash);
    }
    let alpha = style.occludedColor.a * cov;
    if (alpha > 0.001) {
      return vec4f(style.occludedColor.rgb, alpha);
    }
  }

  if (visCenter == 0u && occCenter != 0u) {
    let style = groupStyles[occCenter];
    if (style.params.y >= 0.5 && style.params.w > 0.001) {
      return vec4f(style.occludedColor.rgb, style.params.w);
    }
  }

  discard;
  return vec4f(0.0);
}
