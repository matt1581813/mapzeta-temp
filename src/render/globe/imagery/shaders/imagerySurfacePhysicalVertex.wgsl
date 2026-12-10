// Original ECEF lighting varyings; projected geometry and geographic/Mercator UVs stay unchanged.
struct SurfaceUniforms { mvp:mat4x4f, color:vec4f, anchorHigh:vec4f, anchorLow:vec4f, cameraHigh:vec4f, cameraLow:vec4f }
@group(0) @binding(0) var<uniform> surface:SurfaceUniforms;
struct VertexOutput { @builtin(position) position:vec4f, @location(0) textureCoordinates:vec3f, @location(1) normalWC:vec3f, @location(2) positionWC:vec3f, @location(3) positionRelativeWC:vec3f, /*TEMPORAL_VARYINGS*/ }
@vertex fn main(@location(0) relativePosition:vec3f,@location(1) coordinates:vec3f/*TERRAIN_NORMAL_INPUT*/)->VertexOutput {
  var out:VertexOutput;
  out.position=surface.mvp*vec4f(relativePosition+translateHighLowRelativeToEye(surface.anchorHigh.xyz,surface.anchorLow.xyz,surface.cameraHigh.xyz,surface.cameraLow.xyz),1.0);out.textureCoordinates=coordinates;
  out.positionWC=(surface.anchorHigh.xyz+surface.anchorLow.xyz)+relativePosition;
  out.normalWC=normalize(out.positionWC*naturalLighting.normalScale.xyz);
  out.positionRelativeWC=translateHighLowRelativeToEye(surface.anchorHigh.xyz,surface.anchorLow.xyz,surface.cameraHigh.xyz,surface.cameraLow.xyz)+relativePosition;
  /*TEMPORAL_VERTEX_WRITE*/
  return out;
}
