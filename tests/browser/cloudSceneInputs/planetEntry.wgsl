struct PlanetQuery {position:vec4f,unused:vec4f}
@group(1) @binding(1) var<storage,read> planetQueries:array<PlanetQuery>;
@group(1) @binding(2) var<storage,read_write> planetResults:array<vec4f>;
@compute @workgroup_size(1)
fn cloudPlanetControlMain(@builtin(global_invocation_id) id:vec3u){
 let position=planetQueries[id.x].position.xyz;let height=length(position)-cloudParameters.rows[18].w;let uv=cloudGlobeUv(position);
 let weather=cloudSampleWeather(uv,height,0);let media=cloudSampleMedia(weather,position,uv,0,.5);let offset=id.x*6u;
 planetResults[offset]=vec4f(height,uv,media.extinction);planetResults[offset+1u]=weather.density;planetResults[offset+2u]=weather.heightFraction;
 planetResults[offset+5u]=vec4f(media.weight.xyz,media.scattering);
}
