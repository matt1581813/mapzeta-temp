struct ModelUniforms { color:vec4f, anchorHigh:vec4f, anchorLow:vec4f }
@group(0) @binding(0) var<uniform> model: ModelUniforms;
struct ModelViewProjection { mvp:mat4x4f }
@group(0) @binding(1) var<uniform> modelProjection:ModelViewProjection;
struct ModelViewUniforms { relativeViewProjection:mat4x4f, cameraHigh:vec4f, cameraLow:vec4f }
@group(1) @binding(0) var<uniform> modelView:ModelViewUniforms;
struct VertexOutput { @builtin(position) position:vec4f, /*TEMPORAL_VARYINGS*/ }
fn modelClip(position:vec3f) -> vec4f {
    let relativeOrigin=translateHighLowRelativeToEye(model.anchorHigh.xyz,model.anchorLow.xyz,modelView.cameraHigh.xyz,modelView.cameraLow.xyz);
    // Keep the accepted CPU-double View*linear product and the original GPU operation order.
    return modelProjection.mvp * vec4f(position,0.0) + modelView.relativeViewProjection * vec4f(relativeOrigin,1.0);
}
@vertex fn main(@location(0) position: vec3f) -> VertexOutput {
    var output:VertexOutput;
    output.position=modelClip(position);
    /*TEMPORAL_VERTEX_WRITE*/
    return output;
}
