@group(0) @binding(0) var pyramid: texture_2d<f32>;

fn texelRect(rect: vec4f, level: u32) -> vec4i {
  let size = textureDimensions(pyramid, level).xyxy;
  return clamp(vec4i(floor(rect * vec4f(size))), vec4i(0), vec4i(size) - 1);
}

// Select a mip directly, then account for inclusive endpoints crossing a texel boundary.
// The Web pyramid can be non-power-of-two, so use its actual level dimensions.
fn footprintOccluded(rect: vec4f, closest: f32, wide: bool) -> bool {
  if (closest >= 1.0) { return false; }
  let base = texelRect(rect, 0u);
  let span = max(base.zw - base.xy, vec2i(0));
  let exponent = firstLeadingBit(max(1u, u32(max(span.x, span.y))));
  let last = textureNumLevels(pyramid) - 1u;
  var level = min(last, exponent - min(exponent, u32(wide)));
  var cells = texelRect(rect, level);
  if (any(cells.zw - cells.xy > vec2i(select(1, 3, wide)))) {
    level = min(last, level + 1u);
    cells = texelRect(rect, level);
  }
  if (!wide || all(cells.zw - cells.xy <= vec2i(1))) {
    let corners = min(textureLoad(pyramid, cells.xy, level).x, textureLoad(pyramid, cells.zw, level).x);
    let otherCorners = min(textureLoad(pyramid, cells.xw, level).x, textureLoad(pyramid, cells.zy, level).x);
    return closest < min(corners, otherCorners);
  }
  // Nanite covers every texel of its finer footprint. A single depth hole keeps the box visible.
  for (var y = cells.y; y <= cells.w; y++) {
    for (var x = cells.x; x <= cells.z; x++) {
      if (textureLoad(pyramid, vec2i(x, y), level).x <= closest) { return false; }
    }
  }
  return true;
}

fn fullyOccluded(rect: vec4f, closest: f32) -> bool {
  return footprintOccluded(rect, closest, false);
}
