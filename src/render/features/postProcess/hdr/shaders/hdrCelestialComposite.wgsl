// Original Cesium linear-only HDR composition (Apache-2.0).
struct DisplayParameters { exposure:vec4f, };
@group(1) @binding(0) var<uniform> displayParameters:DisplayParameters;
@group(2) @binding(0) var sceneColor:texture_2d<f32>;
@group(2) @binding(1) var sunColor:texture_2d<f32>;
@group(2) @binding(2) var moonColor:texture_2d<f32>;
@vertex fn displayVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[index],0,1);}
@fragment fn displayFragmentMain(@builtin(position) position:vec4f)->@location(0) vec4f {
  let source=textureLoad(sceneColor,vec2<i32>(position.xy),0);
  let sun = textureLoad(sunColor, vec2<i32>(position.xy), 0);
  let moon = textureLoad(moonColor, vec2<i32>(position.xy), 0);
  let background = sun.rgb * displayParameters.exposure.y * (1.0 - moon.a)
    + moon.rgb * displayParameters.exposure.z;
  let alpha = source.a + (1.0-source.a) * (moon.a + sun.a*(1.0-moon.a));
  // An unlit Globe is display-referred, not lux. Embed its existing linear
  // color in exposure space via inverse Reinhard, so EV affects only bodies.
  let straight=source.rgb/max(source.a,1.0e-20);
  let decoded=select(pow((max(straight,vec3f(0.0))+.055)/1.055,vec3f(2.4)),straight/12.92,straight<=vec3f(.04045))*source.a;
  let unlitSource=select(source.rgb,decoded,displayParameters.exposure.w>1.5);
  let unlit = unlitSource * source.a / max(vec3f(source.a)-unlitSource,vec3f(1.0e-6));
  let ground = select(select(source.rgb*displayParameters.exposure.x,unlit,displayParameters.exposure.w>0.5 && displayParameters.exposure.w<2.5),select(source.rgb,decoded,displayParameters.exposure.w>3.5),displayParameters.exposure.w>2.5 && displayParameters.exposure.w<4.5);
  let combined = max(ground * (1.0-moon.a) * (1.0-sun.a) + background, vec3f(0.0));
  // Additive bloom carries energy even outside the disk's coverage.
  let outputAlpha = select(alpha, 1.0, any(combined > vec3f(0.0)) && displayParameters.exposure.w<2.5);
  return vec4f(combined,outputAlpha);
}
