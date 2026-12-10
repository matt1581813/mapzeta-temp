// Cesium material-inspection formulas,Apache-2.0. ABI adapted to actual high/low and native Reverse-Z.
struct Parameters {
 currentMvp:mat4x4f, previousMvp:mat4x4f,
 currentViewProjection:mat4x4f, previousViewProjection:mat4x4f,
 anchorHigh:vec4f, anchorLow:vec4f,
 currentCameraHigh:vec4f, currentCameraLow:vec4f,
 previousCameraHigh:vec4f, previousCameraLow:vec4f, options:vec4f,
};
@group(1) @binding(0) var<uniform> parameters:Parameters;
fn srgb(v:vec3f)->vec3f {
 return select(1.055*pow(max(v,vec3f(0)),vec3f(1.0/2.4))-.055,12.92*v,v<=vec3f(.0031308));
}
