// Shared Nanite PBR material uniform table ABI, flags, and anisotropic MipFade gradient clamping.
// Contains no @group(3) resource bindings so it can be shared between VisRasterMasked (3 bindings)
// and VisResolvePbr (5 bindings).
struct NanitePbrMaterialRecord {
  // rgb: linear baseColorFactor, a: opacity
  baseColorFactor: vec4f,
  // x: roughnessFactor, y: metallicFactor, z: minResidentMip, w: arrayTexSizePx
  pbrFactors: vec4f,
  // xy: uv scale, zw: uv offset
  uvScaleOffset: vec4f,
  // x: albedoLayer, y: armLayer, z: normalLayer, w: flags (1=albedo, 2=arm, 4=normal, 8=bc5Nor, 16=doubleSided)
  layersAndFlags: vec4u,
}

struct NanitePbrMaterialTable {
  materials: array<NanitePbrMaterialRecord, 256>,
}

const NANITE_PBR_FLAG_HAS_ALBEDO: u32 = 1u;
const NANITE_PBR_FLAG_HAS_ARM: u32 = 2u;
const NANITE_PBR_FLAG_HAS_NORMAL: u32 = 4u;
const NANITE_PBR_FLAG_BC5_NORMAL: u32 = 8u;
const NANITE_PBR_FLAG_DOUBLE_SIDED: u32 = 16u;
const NANITE_PBR_FLAG_ACTIVE: u32 = 32u;
const NANITE_PBR_FLAG_SVT_OWNED: u32 = 64u;
const NANITE_PBR_FLAG_NTC_OWNED: u32 = 128u;
const NANITE_PBR_FLAG_ALPHA_MASK: u32 = 16384u;

struct NaniteClampedGrad {
  ddx: vec2f,
  ddy: vec2f,
}

// Continuous 8x anisotropic fractional MipFade gradient clamp: scales analytic gradients smoothly by the
// exact Jacobian ellipse minor axis so oblique surfaces keep 8x anisotropic filtering at every mip level
// and crossfade cleanly across resident mip boundaries without ever falling back to 1x isotropic sampling.
fn clampNaniteAnisoGrad(
  dUvDx: vec2f,
  dUvDy: vec2f,
  minResidentMip: f32,
  texSizePx: f32
) -> NaniteClampedGrad {
  if (minResidentMip <= 0.001) {
    return NaniteClampedGrad(dUvDx, dUvDy);
  }
  let gX = dUvDx * texSizePx;
  let gY = dUvDy * texSizePx;
  let a = dot(gX, gX);
  let c = dot(gY, gY);
  let b = dot(gX, gY);
  let diff = a - c;
  let disc = sqrt(max(diff * diff + 4.0 * b * b, 0.0));
  let majorAxis = sqrt(max(0.5 * (a + c + disc), 0.0));
  let safetyGuard = min(minResidentMip, 0.02);
  let minFootprint = exp2(minResidentMip + safetyGuard);
  if (majorAxis <= 1e-5) {
    let isoGrad = minFootprint / max(texSizePx, 1.0);
    return NaniteClampedGrad(vec2f(isoGrad, 0.0), vec2f(0.0, isoGrad));
  }
  let det = abs(gX.x * gY.y - gX.y * gY.x);
  let minorAxis = det / majorAxis;
  let anisoFootprint = max(minorAxis, majorAxis * 0.125);
  let gradScale = max(1.0, minFootprint / max(anisoFootprint, 1e-5));
  return NaniteClampedGrad(dUvDx * gradScale, dUvDy * gradScale);
}
