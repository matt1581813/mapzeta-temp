// Shared per-instance / per-feature style decoding and evaluation for unified Nanite passes.
// Expects `featureStyleArena: array<u32>` to be declared by the including shader.
const NANITE_STYLE_FLAG_HIDDEN: u32 = 1u;
const NANITE_STYLE_FLAG_HAS_COLOR: u32 = 2u;
const NANITE_STYLE_FLAG_COLOR_TINT: u32 = 4u;
const NANITE_STYLE_FLAG_HAS_ALPHA: u32 = 8u;
const NANITE_STYLE_FLAG_HAS_HIGHLIGHT: u32 = 16u;
const NANITE_STYLE_FLAG_ALPHA_ZERO: u32 = 32u;
const NANITE_STYLE_FLAG_TRANSLUCENT: u32 = 64u;
const NANITE_STYLE_FLAG_OUTLINE: u32 = 128u;
const NANITE_STYLE_FLAG_OUTLINE_XRAY: u32 = 256u;
const NANITE_STYLE_FLAG_DESTROYED: u32 = 512u;

const NANITE_INST_FLAG_BLEND: u32 = 1u;
const NANITE_INST_FLAG_INSTANCE_STYLE: u32 = 2u;
const NANITE_INST_FLAG_FEATURE_STYLE: u32 = 4u;
const NANITE_INST_FLAG_MIXED_TRANSLUCENT: u32 = 8u;
const NANITE_INST_FLAG_OUTLINE: u32 = 16u;
const NANITE_INST_FLAG_OUTLINE_XRAY: u32 = 32u;
const NANITE_INST_FLAG_FEATURE_TRANSFORM: u32 = 64u;
const NANITE_INST_FLAG_PBR_MATERIAL: u32 = 128u;
const NANITE_INST_FLAG_Y_UP: u32 = 256u;

const NANITE_FEATURE_NONE: u32 = 0xffffffffu;

struct NaniteFeatureMatrix {
  r0: vec4f,
  r1: vec4f,
  r2: vec4f,
  enabled: u32,
}

fn decodeClusterFeatureId(
  featureMeta: u32,
  featureDataByteOffset: u32,
  triIdx: u32,
  triVertex0: u32
) -> u32 {
  if ((featureMeta & 0x80000000u) == 0u) {
    return NANITE_FEATURE_NONE;
  }
  let mode = (featureMeta >> 29u) & 3u;
  if (mode == 0u) {
    let constantId = featureMeta & 0x1fffffffu;
    return select(constantId, NANITE_FEATURE_NONE, constantId == 0x1fffffffu);
  }
  let elemIndex = select(triIdx, triVertex0, mode == 2u);
  let widthShift = (featureMeta >> 27u) & 3u;
  if (widthShift == 0u) {
    let bytePos = featureDataByteOffset + elemIndex;
    let word = featureStyleArena[bytePos >> 2u];
    let v = (word >> ((bytePos & 3u) * 8u)) & 0xffu;
    return select(v, NANITE_FEATURE_NONE, v == 0xffu);
  }
  if (widthShift == 1u) {
    let bytePos = featureDataByteOffset + (elemIndex << 1u);
    let word = featureStyleArena[bytePos >> 2u];
    let v = (word >> ((bytePos & 2u) * 8u)) & 0xffffu;
    return select(v, NANITE_FEATURE_NONE, v == 0xffffu);
  }
  return featureStyleArena[(featureDataByteOffset >> 2u) + elemIndex];
}

fn resolveNaniteStyleOffset(
  instInfoY: u32,
  instInfoZ: u32,
  instInfoW: u32,
  featureMeta: u32,
  featureDataByteOffset: u32,
  triIdx: u32,
  triVertex0: u32
) -> u32 {
  if ((instInfoZ & NANITE_INST_FLAG_FEATURE_STYLE) != 0u && instInfoW != 0u && (featureMeta & 0x80000000u) != 0u) {
    let styleMapBase = featureStyleArena[instInfoW];
    let localCount = featureStyleArena[instInfoW + 3u];
    if (styleMapBase != 0u) {
      let localId = decodeClusterFeatureId(featureMeta, featureDataByteOffset, triIdx, triVertex0);
      if (localId < localCount) {
        let featureStyleOff = featureStyleArena[styleMapBase + localId];
        if (featureStyleOff != 0u) {
          return featureStyleOff;
        }
      }
    }
  }
  if ((instInfoZ & NANITE_INST_FLAG_INSTANCE_STYLE) != 0u) {
    return instInfoY >> 2u;
  }
  return 0u;
}

fn loadNaniteFeatureMatrix(
  instInfoZ: u32,
  instInfoW: u32,
  localId: u32,
  usePrev: bool
) -> NaniteFeatureMatrix {
  if ((instInfoZ & NANITE_INST_FLAG_FEATURE_TRANSFORM) == 0u || instInfoW == 0u) {
    return NaniteFeatureMatrix(vec4f(1.0, 0.0, 0.0, 0.0), vec4f(0.0, 1.0, 0.0, 0.0), vec4f(0.0, 0.0, 1.0, 0.0), 0u);
  }
  let matBase = featureStyleArena[instInfoW + 1u];
  if (matBase == 0u) {
    return NaniteFeatureMatrix(vec4f(1.0, 0.0, 0.0, 0.0), vec4f(0.0, 1.0, 0.0, 0.0), vec4f(0.0, 0.0, 1.0, 0.0), 0u);
  }
  // Bit 31 of header[2] redirects shared constant-feature GPU placements to a compact virtual transform slot.
  let xformHint = featureStyleArena[instInfoW + 2u];
  let effectiveLocalId = select(localId, xformHint & 0x7fffffffu, (xformHint & 0x80000000u) != 0u);
  let hdrFlags = featureStyleArena[matBase];
  let matLocalCount = featureStyleArena[matBase + 1u];
  if (effectiveLocalId >= matLocalCount) {
    return NaniteFeatureMatrix(vec4f(1.0, 0.0, 0.0, 0.0), vec4f(0.0, 1.0, 0.0, 0.0), vec4f(0.0, 0.0, 1.0, 0.0), 0u);
  }
  let activeParity = hdrFlags & 1u;
  let prevValid = (hdrFlags & 2u) != 0u;
  let parity = select(activeParity, activeParity ^ 1u, usePrev && prevValid);
  let mOff = matBase + 4u + effectiveLocalId * 24u + parity * 12u;
  let r0 = vec4f(
    bitcast<f32>(featureStyleArena[mOff]),
    bitcast<f32>(featureStyleArena[mOff + 1u]),
    bitcast<f32>(featureStyleArena[mOff + 2u]),
    bitcast<f32>(featureStyleArena[mOff + 3u])
  );
  let r1 = vec4f(
    bitcast<f32>(featureStyleArena[mOff + 4u]),
    bitcast<f32>(featureStyleArena[mOff + 5u]),
    bitcast<f32>(featureStyleArena[mOff + 6u]),
    bitcast<f32>(featureStyleArena[mOff + 7u])
  );
  let r2 = vec4f(
    bitcast<f32>(featureStyleArena[mOff + 8u]),
    bitcast<f32>(featureStyleArena[mOff + 9u]),
    bitcast<f32>(featureStyleArena[mOff + 10u]),
    bitcast<f32>(featureStyleArena[mOff + 11u])
  );
  let prevSameAsCurr = (hdrFlags & 4u) != 0u;
  return NaniteFeatureMatrix(r0, r1, r2, 1u | select(0u, 2u, prevSameAsCurr));
}

fn mulNaniteFeatureMatrix(m: NaniteFeatureMatrix, p: vec3f) -> vec3f {
  if ((m.enabled & 1u) == 0u) {
    return p;
  }
  let p4 = vec4f(p, 1.0);
  return vec3f(dot(m.r0, p4), dot(m.r1, p4), dot(m.r2, p4));
}

fn applyNaniteFeatureTransform(
  instInfoZ: u32,
  instInfoW: u32,
  featureMeta: u32,
  featureDataByteOffset: u32,
  triIdx: u32,
  triVertex0: u32,
  localPos: vec3f,
  usePrev: bool
) -> vec3f {
  if ((instInfoZ & NANITE_INST_FLAG_FEATURE_TRANSFORM) == 0u || instInfoW == 0u || (featureMeta & 0x80000000u) == 0u) {
    return localPos;
  }
  let localId = decodeClusterFeatureId(featureMeta, featureDataByteOffset, triIdx, triVertex0);
  let mat = loadNaniteFeatureMatrix(instInfoZ, instInfoW, localId, usePrev);
  return mulNaniteFeatureMatrix(mat, localPos);
}

fn evaluateNaniteStyleColor(baseColor: vec4f, styleOff: u32, hdrScale: f32) -> vec4f {
  if (styleOff == 0u) {
    return vec4f(baseColor.rgb * hdrScale, baseColor.a);
  }
  let flags = featureStyleArena[styleOff + 8u];
  var rgb = baseColor.rgb;
  var alpha = baseColor.a;
  if ((flags & NANITE_STYLE_FLAG_HAS_COLOR) != 0u) {
    let styleRgb = vec3f(
      bitcast<f32>(featureStyleArena[styleOff]),
      bitcast<f32>(featureStyleArena[styleOff + 1u]),
      bitcast<f32>(featureStyleArena[styleOff + 2u])
    );
    if ((flags & NANITE_STYLE_FLAG_COLOR_TINT) != 0u) {
      rgb = rgb * styleRgb;
    } else {
      rgb = styleRgb;
    }
  }
  if ((flags & NANITE_STYLE_FLAG_HAS_ALPHA) != 0u) {
    alpha = bitcast<f32>(featureStyleArena[styleOff + 3u]);
  }
  if ((flags & NANITE_STYLE_FLAG_HAS_HIGHLIGHT) != 0u) {
    let hlRgb = vec3f(
      bitcast<f32>(featureStyleArena[styleOff + 4u]),
      bitcast<f32>(featureStyleArena[styleOff + 5u]),
      bitcast<f32>(featureStyleArena[styleOff + 6u])
    );
    let hlBlend = bitcast<f32>(featureStyleArena[styleOff + 7u]);
    rgb = mix(rgb, hlRgb, hlBlend);
  }
  return vec4f(rgb * hdrScale, alpha);
}

fn isNaniteStyleOpaqueDrawable(instInfoZ: u32, styleOff: u32) -> bool {
  if (styleOff == 0u) {
    return (instInfoZ & NANITE_INST_FLAG_BLEND) == 0u;
  }
  let flags = featureStyleArena[styleOff + 8u];
  if ((flags & (NANITE_STYLE_FLAG_HIDDEN | NANITE_STYLE_FLAG_DESTROYED |
      NANITE_STYLE_FLAG_ALPHA_ZERO | NANITE_STYLE_FLAG_TRANSLUCENT)) != 0u) {
    return false;
  }
  if ((flags & NANITE_STYLE_FLAG_HAS_ALPHA) != 0u) {
    return true;
  }
  return (instInfoZ & NANITE_INST_FLAG_BLEND) == 0u;
}

fn isNaniteStyleGlassDrawable(instInfoZ: u32, baseAlpha: f32, styleOff: u32) -> bool {
  if (styleOff == 0u) {
    return (instInfoZ & NANITE_INST_FLAG_BLEND) != 0u && baseAlpha > 0.0;
  }
  let flags = featureStyleArena[styleOff + 8u];
  if ((flags & (NANITE_STYLE_FLAG_HIDDEN | NANITE_STYLE_FLAG_DESTROYED |
      NANITE_STYLE_FLAG_ALPHA_ZERO)) != 0u) {
    return false;
  }
  if ((flags & NANITE_STYLE_FLAG_TRANSLUCENT) != 0u) {
    return true;
  }
  if ((flags & NANITE_STYLE_FLAG_HAS_ALPHA) != 0u) {
    return false;
  }
  return (instInfoZ & NANITE_INST_FLAG_BLEND) != 0u && baseAlpha > 0.0;
}

fn isNaniteStylePickable(instInfoZ: u32, baseAlpha: f32, styleOff: u32, glassOnly: bool) -> bool {
  if (glassOnly) {
    return isNaniteStyleGlassDrawable(instInfoZ, baseAlpha, styleOff);
  }
  if (styleOff == 0u) {
    return baseAlpha > 0.0;
  }
  let flags = featureStyleArena[styleOff + 8u];
  return (flags & (NANITE_STYLE_FLAG_HIDDEN | NANITE_STYLE_FLAG_DESTROYED |
      NANITE_STYLE_FLAG_ALPHA_ZERO)) == 0u;
}

fn getNaniteStyleOutlineGroup(styleOff: u32) -> u32 {
  if (styleOff == 0u) {
    return 0u;
  }
  let flags = featureStyleArena[styleOff + 8u];
  if ((flags & (NANITE_STYLE_FLAG_HIDDEN | NANITE_STYLE_FLAG_DESTROYED)) != 0u ||
      (flags & NANITE_STYLE_FLAG_OUTLINE) == 0u) {
    return 0u;
  }
  return featureStyleArena[styleOff + 9u] & 0xffu;
}
