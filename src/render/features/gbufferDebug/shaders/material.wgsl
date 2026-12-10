struct MaterialOutput { @location(0) baseAO:vec4f, @location(1) normal:vec2f, @location(2) material:vec4f, @location(3) emissive:vec4f, @location(4) motion:vec2f, };
@fragment fn fragmentMain(input:VertexOutput)->MaterialOutput {
 var out:MaterialOutput;
 out.baseAO=vec4f(.18,.4,.7,.6);out.normal=vec2f(1.0/3.0);
 out.material=vec4f(.25,.5,.04,7.0/255.0);out.emissive=vec4f(.1,.2,.3,0);out.motion=vec2f(0);
 // Previous minus current top-left UV with unjittered transforms. Behind-eye samples have no valid reprojection.
 if(input.previous.w>0&&input.current.w>0){out.motion=(input.previous.xy/input.previous.w-input.current.xy/input.current.w)*vec2f(.5,-.5);}
 return out;
}
