// Original Cesium linear-only HDR composition (Apache-2.0).
struct DisplayParameters { exposure:vec4f, };
@group(1) @binding(0) var<uniform> displayParameters:DisplayParameters;
@group(2) @binding(0) var sceneColor:texture_2d<f32>;
@vertex fn displayVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[index],0,1);}
@fragment fn displayFragmentMain(@builtin(position) position:vec4f)->@location(0) vec4f {
  let source=textureLoad(sceneColor,vec2i(position.xy),0);
  if(source.a<=0.0){return vec4f(0.0);}
  return vec4f(select(max(source.rgb,vec3f(0.0))*displayParameters.exposure.x,source.rgb,displayParameters.exposure.w>2.5 && displayParameters.exposure.w<4.5),source.a);
}
