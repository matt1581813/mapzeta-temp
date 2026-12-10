@group(2) @binding(0) var baseAO:texture_2d<f32>;
@group(2) @binding(1) var normals:texture_2d<f32>;
@group(2) @binding(2) var material:texture_2d<f32>;
@group(2) @binding(3) var emissive:texture_2d<f32>;
@group(2) @binding(4) var motion:texture_2d<f32>;
@group(2) @binding(5) var depth:texture_depth_2d;
@vertex fn vertexMain(@location(0) position:vec2f)->@builtin(position) vec4f{return vec4f(position,0,1);}
@fragment fn fragmentMain(@builtin(position) position:vec4f)->@location(0) vec4f {
 let p=vec2i(position.xy);let selector=u32(parameters.options.x);var color=textureLoad(baseAO,p,0).rgb;
 if(selector==1u){let oct=textureLoad(normals,p,0).rg;var n=vec3f(oct,1.0-abs(oct.x)-abs(oct.y));if(n.z<0){n=vec3f((1.0-abs(n.yx))*select(vec2f(-1),vec2f(1),n.xy>=vec2f(0)),n.z);}color=normalize(n)*.5+.5;
 }else if(selector==2u){color=textureLoad(material,p,0).rgb;
 }else if(selector==3u){color=textureLoad(emissive,p,0).rgb;
 }else if(selector==4u){return vec4f(textureLoad(motion,p,0).rg*16.0+.5,.5,1);
 }else if(selector==5u){return vec4f(vec3f(textureLoad(depth,p,0)),1);}
 return vec4f(srgb(color),1);
}
