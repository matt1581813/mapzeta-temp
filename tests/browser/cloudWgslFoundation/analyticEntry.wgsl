@group(1) @binding(1) var<storage,read> queries:array<vec4f>;
@group(1) @binding(2) var<storage,read_write> results:array<vec4f>;
@compute @workgroup_size(1) fn cloudAnalyticMain(@builtin(global_invocation_id) id:vec3u){
 results[0]=vec4f(textureLoad(cloudShape,vec3i(1,2,3),0).r,textureSampleLevel(cloudShape,cloudLinear,vec3f(0.5),0).r,textureSampleLevel(cloudShape,cloudLinear,vec3f(-0.25,0.5,0.625),0).r,textureSampleLevel(cloudShape,cloudNearest,vec3f(-0.25,0.5,0.625),0).r);
 results[1]=textureLoad(cloudWeather,vec2i(0,0),0);
 results[2]=textureLoad(cloudWeather,vec2i(0,1),0);
 results[3]=textureSampleLevel(cloudWeather,cloudLinear,vec2f(0.5),1);
}
