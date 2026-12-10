struct SurfaceUniforms { mvp:mat4x4f, color:vec4f, anchorHigh:vec4f, anchorLow:vec4f, cameraHigh:vec4f, cameraLow:vec4f }
@group(0) @binding(0) var<uniform> surface:SurfaceUniforms;
struct VertexOutput { @builtin(position) position:vec4f, @location(0) textureCoordinates:vec3f, /*TEMPORAL_VARYINGS*/ }
@vertex fn main(@location(0) relativePosition:vec3f,@location(1) textureCoordinates:vec3f)->VertexOutput {
    var output:VertexOutput;
    output.position=surface.mvp*vec4f(relativePosition+translateHighLowRelativeToEye(surface.anchorHigh.xyz,surface.anchorLow.xyz,surface.cameraHigh.xyz,surface.cameraLow.xyz),1.0);
    output.textureCoordinates=textureCoordinates;
    /*TEMPORAL_VERTEX_WRITE*/
    return output;
}
