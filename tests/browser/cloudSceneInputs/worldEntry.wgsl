struct WorldQuery {high:vec4f,low:vec4f}
@group(1) @binding(1) var<storage,read> worldQueries:array<WorldQuery>;
@group(1) @binding(2) var<storage,read_write> worldResults:array<vec4f>;
@compute @workgroup_size(1)
fn cloudWorldMain(@builtin(global_invocation_id) id:vec3u){
 let query=worldQueries[id.x];let point=cloudWorldPoint(query.high.xyz,query.low.xyz);
 let weather=cloudWorldWeather(point,0);let media=cloudWorldMedia(weather,point,0,.5);
 let offset=id.x*6u;
 worldResults[offset]=vec4f(point.height,cloudGlobeUv(point.normal),media.extinction);
 worldResults[offset+1u]=weather.density;worldResults[offset+2u]=weather.heightFraction;
 worldResults[offset+3u]=vec4f(point.shapePhase,0);worldResults[offset+4u]=vec4f(point.detailPhase,0);worldResults[offset+5u]=vec4f(media.weight.xyz,media.scattering);
}
