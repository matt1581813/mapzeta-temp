// Shared GPU On-Demand JPEG Block-Cache Sampling Library (usable by both ordinary glTF and Nanite / oblique).
// Looks up resident 16x16 MCU blocks (with 1px guard band) from the shared decoded atlas,
// atomically queues cache misses for next frame's GPU compute decode, and falls back smoothly to coarser mips.

const JPEG_SAMPLE_INVALID_SLOT: u32 = 0xffffffffu;
const JPEG_SAMPLE_MIP_STRIDE: u32 = 20u;
const JPEG_SAMPLE_TEX_STRIDE: u32 = 4u;

struct JpegSampleAtlasParams {
  pageSize: u32,
  slotPitch: u32,
  innerSize: u32,
  guardBand: u32,
  slotsPerRow: u32,
  slotsPerPage: u32,
  pageCount: u32,
  totalSlots: u32,
  totalKeys: u32,
  texCount: u32,
  texMetaWordOffset: u32,
  mipInfoWordOffset: u32,
}

fn jpegSrgbToLinear(c: vec3f) -> vec3f {
  let lo = c / 12.92;
  let hi = pow(max((c + vec3f(0.055)) / 1.055, vec3f(0.0)), vec3f(2.4));
  return select(hi, lo, c <= vec3f(0.04045));
}

fn jpegAtlasUvForSlot(
  atlasCfg: JpegSampleAtlasParams,
  slotIdx: u32,
  localPx: vec2f
) -> vec3f {
  let page = slotIdx / atlasCfg.slotsPerPage;
  let pageLocal = slotIdx - page * atlasCfg.slotsPerPage;
  let slotY = pageLocal / atlasCfg.slotsPerRow;
  let slotX = pageLocal - slotY * atlasCfg.slotsPerRow;
  let invPage = 1.0 / f32(atlasCfg.pageSize);
  let clamped = clamp(localPx, vec2f(0.5), vec2f(f32(atlasCfg.innerSize) - 0.5));
  let u = (f32(slotX * atlasCfg.slotPitch + atlasCfg.guardBand) + clamped.x) * invPage;
  let v = (f32(slotY * atlasCfg.slotPitch + atlasCfg.guardBand) + clamped.y) * invPage;
  return vec3f(u, v, f32(page));
}
