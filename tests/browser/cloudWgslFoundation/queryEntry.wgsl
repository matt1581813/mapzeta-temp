@group(1) @binding(1) var<storage,read> queries:array<vec4f>;
@group(1) @binding(2) var<storage,read_write> results:array<vec4f>;
@compute @workgroup_size(1) fn cloudQueryMain(@builtin(global_invocation_id) id:vec3u){
 let base=id.x*10u;let destination=id.x*13u;let a=queries[base];let b=queries[base+1u];let c=queries[base+2u];let r=queries[base+3u];let e=queries[base+4u];let f=queries[base+5u];
 let uv=cloudGlobeUv(a.xyz);let sampleUv=select(uv,c.xy,id.x<160u);let weather=cloudSampleWeather(sampleUv,length(a.xyz)-6360000.0,a.w);let media=cloudSampleMedia(weather,a.xyz,sampleUv,a.w,b.w);
 let ground=cloudRayIntersectsGround(a.xyz,b.xyz,r.x);let hits=cloudRaySpheres(a.xyz,b.xyz,r);let nearFar=cloudRayNearFar(ground,hits,e.x,e.y,e.z,e.w,200000.0);
 let od=cloudMarchOpticalDepth(a.xyz,b.xyz,i32(c.w),a.w,b.w);
 results[destination]=vec4f(textureSampleLevel(cloudShape,cloudLinear,f.xyz,0).r,textureSampleLevel(cloudDetail,cloudLinear,f.xyz,0).r,cloudGetSTBN(vec2i(i32(id.x),0),i32(c.z)),0);
 results[destination+1u]=textureSampleLevel(cloudTurbulence,cloudLinear,c.xy,f.w);
 results[destination+2u]=weather.heightFraction;results[destination+3u]=weather.density;results[destination+4u]=media.weight;results[destination+5u]=vec4f(media.scattering,media.extinction,0,0);
 results[destination+6u]=vec4f(uv,nearFar);results[destination+7u]=hits.first;results[destination+8u]=hits.second;results[destination+9u]=vec4f(od.opticalDepth,od.rayDistance,0,0);
 results[destination+10u]=vec4f(cloudRelativeHighLow(queries[base+6u].xyz,queries[base+7u].xyz,queries[base+8u].xyz,queries[base+9u].xyz),0);
 results[destination+11u]=textureSampleLevel(cloudWeather,cloudLinear,c.xy,f.w);
 results[destination+12u]=vec4f(cloudShadowNearFar(ground,hits,e.x,e.y,2200.0,200000.0),cloudHazeNearFar(ground,hits,e.x,e.y,e.w));
}
