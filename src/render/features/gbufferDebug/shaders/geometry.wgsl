struct VertexOutput { @builtin(position) position:vec4f, @location(0) current:vec4f, @location(1) previous:vec4f, };
@vertex fn vertexMain(@location(0) position:vec2f)->VertexOutput {
 let currentOrigin=translateHighLowRelativeToEye(parameters.anchorHigh.xyz,parameters.anchorLow.xyz,parameters.currentCameraHigh.xyz,parameters.currentCameraLow.xyz);
 let previousOrigin=translateHighLowRelativeToEye(parameters.anchorHigh.xyz,parameters.anchorLow.xyz,parameters.previousCameraHigh.xyz,parameters.previousCameraLow.xyz);
 var out:VertexOutput;
 out.current=parameters.currentMvp*vec4f(position,0,0)+parameters.currentViewProjection*vec4f(currentOrigin,1);
 out.previous=parameters.previousMvp*vec4f(position,0,0)+parameters.previousViewProjection*vec4f(previousOrigin,1);
 // Camera already supplies WebGPU[0,w] Reverse-Z; do not apply the original GL[-w,w] remapping.
 out.position=out.current;
 return out;
}
