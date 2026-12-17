// Shared 240B MassDestruction uniform ABI and 80B ShatterShard layout shared by GPU shatter compute, shard render, and 3D vortex streamlines.
struct MassUniforms {
  basisEast: vec4f,
  basisNorth: vec4f,
  basisUp: vec4f,
  targetSpec: vec4f,
  scopeVolume: vec4f,
  detachSpec: vec4f,
  vortexCore: vec4f,
  vortexGeom: vec4f,
  simControl: vec4f,
  metaSeed: vec4f,
  shatterSpec: vec4f,
  vortexShape: vec4f,
  streamlineSpec: vec4f,
  streamlineColor: vec4f,
  materialPhys: vec4f,
}

struct ShatterShard {
  // xyz: ENU position relative to originEcef (m), w: state (0=dead, 1=airborne, 2=settled)
  posState: vec4f,
  // xyz: ENU velocity (m/s), w: sleepTimer (s)
  velSleep: vec4f,
  // xyzw: unit ENU orientation quaternion
  quat: vec4f,
  // xyz: ENU angular velocity (rad/s), w: bitcast<f32>(templateId | (materialClass << 8u) | (matSlot << 24u))
  angVelMeta: vec4f,
  // xyz: physical 3D scale (width, height, thickness in meters), w: colorSeed [0, 1]
  scaleTint: vec4f,
}
