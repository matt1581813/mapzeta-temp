// Cesium relative-to-eye convention (Apache-2.0,CesiumJS Contributors).
// Never reconstruct a large f32 world position before subtracting the eye.
fn translateHighLowRelativeToEye(positionHigh:vec3f,positionLow:vec3f,cameraHigh:vec3f,cameraLow:vec3f)->vec3f {
  let highDifference=positionHigh-cameraHigh;
  let lowDifference=positionLow-cameraLow;
  return highDifference+lowDifference;
}
