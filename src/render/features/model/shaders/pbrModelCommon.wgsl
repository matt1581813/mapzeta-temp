// Shared stage-neutral ABI structs, @group(0)/@group(1) uniform bindings, and material flags
// for ordinary textured PBR glTF vertex and fragment shaders.
struct PbrModelDrawUniforms {
  anchorHigh: vec4f, // xyz: anchorHigh, w: alphaCutoff (MASK)
  anchorLow: vec4f,  // xyz: anchorLow, w: transmissionFactor (KHR_materials_transmission)
  mvp: mat4x4f,
  prevAnchorHigh: vec4f,
  prevAnchorLow: vec4f,
  prevMvp: mat4x4f,
  normalMat0: vec4f, // xyz: linearWorld col0, w: enuUp.x
  normalMat1: vec4f, // xyz: linearWorld col1, w: enuUp.y
  normalMat2: vec4f, // xyz: linearWorld col2, w: enuUp.z
  baseColorFactor: vec4f,
  pbrFactors: vec4f, // x: roughness, y: metallic, z: normalScale, w: hdrScale
  materialMeta: vec4u, // x: flags, y: ntcSlot/svtSlot, z: jpegTexId, w: frameSerial
}

struct PbrModelViewUniforms {
  relativeViewProjection: mat4x4f,
  cameraHigh: vec4f,
  cameraLow: vec4f,
  prevRelativeViewProjection: mat4x4f,
  prevCameraHigh: vec4f,
  prevCameraLow: vec4f,
  jitterParams: vec4f, // xy: currJitterUv, z: historyValid (0/1), w: stationary (0/1)
}

@group(0) @binding(0) var<uniform> drawU: PbrModelDrawUniforms;
@group(1) @binding(0) var<uniform> viewU: PbrModelViewUniforms;

const PBR_FLAG_HAS_ALBEDO: u32 = 1u;
const PBR_FLAG_HAS_ARM: u32 = 2u;
const PBR_FLAG_HAS_NORMAL: u32 = 4u;
const PBR_FLAG_NORMAL_BC5: u32 = 8u;
const PBR_FLAG_ARM_BC4: u32 = 16u;
const PBR_FLAG_DOUBLE_SIDED: u32 = 32u;
const PBR_FLAG_PREV_VALID: u32 = 64u;
const PBR_FLAG_STATIONARY: u32 = 128u;
const PBR_FLAG_ALPHA_MASK: u32 = 256u;
const PBR_FLAG_TRANSMISSION: u32 = 512u;
