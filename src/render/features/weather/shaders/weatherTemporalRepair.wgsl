struct WeatherRepairOutput {
    @location(0) color:vec4f,
    @location(1) front:f32,
    @location(2) complete:vec2f,
    @location(3) moments:vec2f,
}

@fragment fn weatherRepairFragment(@builtin(position) position:vec4f)->WeatherRepairOutput {
    let pixel=vec2i(position.xy);
    if(textureLoad(cloudOpaqueCoverage,pixel,0).a<=0.){discard;}
    let sampled=min((pixel/4)*4+vec2i(cloudBayer.offsetSlice.xy),vec2i(cloudView.viewport.xy)-1);
    if(all(sampled==pixel)){discard;}
    let ray=cloudRayForCoverage(position.xy,true);
    if(ray.truncatedLimit<0.){discard;}
    let signal=cloudEvaluateLayerForRay(ray,position.xy,i32(cloudBayer.offsetSlice.z));
    // A ray stopped by opaque geometry cannot contribute a complete observation to the next frame.
    return WeatherRepairOutput(signal.color,signal.front,vec2f(0.),vec2f(0.));
}
